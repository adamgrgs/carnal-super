import { CronExpressionParser } from 'cron-parser';

import {
  AGENT_ID,
  ALLOWED_CHAT_ID,
  MISSION_TIMEOUT_MS,
  SMART_ROUTING_CHEAP_MODEL,
  SUPERHUMAN_ENABLED,
  agentDefaultModel,
  agentMcpAllowlist,
  agentSystemPrompt,
} from './config.js';
import {
  MissionTask,
  MissionTaskStep,
  getDueTasks,
  getSession,
  setSession,
  logConversationTurn,
  markTaskRunning,
  updateTaskAfterRun,
  resetStuckTasks,
  claimNextMissionTask,
  completeMissionTask,
  claimNextReadyMissionStep,
  completeMissionTaskStep,
  createMissionTaskSteps,
  getMissionTaskSteps,
  getMissionTaskArtifacts,
  upsertMissionTaskArtifact,
  hasFailedMissionSteps,
  hasPendingMissionSteps,
  resetStuckMissionTasks,
} from './db.js';
import { logger } from './logger.js';
import { messageQueue } from './message-queue.js';
import { runAgent } from './agent.js';
import { formatForTelegram, splitMessage } from './bot.js';
import { buildMemoryContext } from './memory.js';
import { emitChatEvent } from './state.js';

type Sender = (text: string) => Promise<void>;

/** Max time (ms) a scheduled or mission task can run before being killed. */
const TASK_TIMEOUT_MS = MISSION_TIMEOUT_MS;

let sender: Sender;

/**
 * In-memory set of task IDs currently being executed.
 * Acts as a fast-path guard alongside the DB-level lock in markTaskRunning.
 */
const runningTaskIds = new Set<string>();

/**
 * Initialise the scheduler. Call once after the Telegram bot is ready.
 * @param send  Function that sends a message to the user's Telegram chat.
 */
let schedulerAgentId = 'main';

export function initScheduler(send: Sender, agentId = 'main'): void {
  if (!ALLOWED_CHAT_ID) {
    logger.warn('ALLOWED_CHAT_ID not set — scheduler will not send results');
  }
  sender = send;
  schedulerAgentId = agentId;

  // Recover tasks stuck in 'running' from a previous crash
  const recovered = resetStuckTasks(agentId);
  if (recovered > 0) {
    logger.warn({ recovered, agentId }, 'Reset stuck tasks from previous crash');
  }
  const recoveredMission = resetStuckMissionTasks(agentId);
  if (recoveredMission > 0) {
    logger.warn({ recovered: recoveredMission, agentId }, 'Reset stuck mission tasks from previous crash');
  }

  setInterval(() => void runDueTasks(), 60_000);
  // Mission tasks (especially chat-type) need sub-minute latency. Run a
  // self-pacing loop: poll every 2s when work is flowing, back off up to
  // 30s when the queue is idle. Keeps chat latency sub-second under load
  // and avoids burning ~216k no-op DB reads per agent per day at rest.
  scheduleNextMissionPoll(2_000);
  logger.info({ agentId }, 'Scheduler started (scheduled: 60s, mission: 2-30s adaptive)');
}

const MISSION_POLL_MIN_MS = 2_000;
const MISSION_POLL_MAX_MS = 30_000;
let missionPollDelay = MISSION_POLL_MIN_MS;

function scheduleNextMissionPoll(delay: number): void {
  setTimeout(async () => {
    try {
      const claimed = await runDueMissionTasks();
      // Reset to fast polling on any claim (chat latency is a user-facing
      // signal). Otherwise widen by ~50% up to the cap.
      if (claimed) {
        missionPollDelay = MISSION_POLL_MIN_MS;
      } else {
        missionPollDelay = Math.min(MISSION_POLL_MAX_MS, Math.floor(missionPollDelay * 1.5));
      }
    } catch (err) {
      logger.error({ err }, 'Mission poll iteration failed');
    } finally {
      scheduleNextMissionPoll(missionPollDelay);
    }
  }, delay);
}

function extractJsonArray(text: string): unknown[] | null {
  const fence = text.match(/```json\s*([\s\S]*?)```/i);
  const candidate = fence?.[1] ?? text;
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseVerifierFeedback(text: string): { revise: boolean; feedback: string } {
  const verdictMatch = text.match(/VERDICT:\s*(PASS|REVISE)/i);
  const revise = (verdictMatch?.[1] || '').toUpperCase() === 'REVISE';
  const feedbackMatch = text.match(/FEEDBACK:\s*([\s\S]*)/i);
  return { revise, feedback: feedbackMatch?.[1]?.trim() || text.trim() };
}

function summarizeArtifacts(taskId: string, maxItems = 12): string {
  const artifacts = getMissionTaskArtifacts(taskId, maxItems);
  if (artifacts.length === 0) return '';
  const lines = artifacts
    .slice()
    .reverse()
    .map((a) => `- ${a.key}: ${a.value.slice(0, 500)}`);
  return `[Mission artifacts]\n${lines.join('\n')}\n[End mission artifacts]`;
}

async function ensureMissionPlan(task: MissionTask, abortController: AbortController): Promise<MissionTaskStep[]> {
  const existing = getMissionTaskSteps(task.id);
  if (existing.length > 0) return existing;

  const planPrompt = `Break this mission into executable DAG steps.
Return JSON array only. Max 6 steps.
Each item must be:
{"step_index":1,"title":"...","prompt":"...","depends_on":[]}

Rules:
- step_index starts at 1 and is unique.
- depends_on references earlier step_index values.
- Keep prompts concrete and execution-ready.

MISSION TITLE:
${task.title}

MISSION PROMPT:
${task.prompt}`;

  const planner = await runAgent(
    planPrompt,
    undefined,
    () => {},
    undefined,
    SMART_ROUTING_CHEAP_MODEL,
    abortController,
    undefined,
    agentMcpAllowlist,
  );

  const parsed = planner.text ? extractJsonArray(planner.text) : null;
  const normalized: Array<{ step_index: number; title: string; prompt: string; depends_on?: number[] }> = [];

  if (parsed) {
    for (const raw of parsed) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const stepIndex = Number(obj.step_index);
      const title = String(obj.title ?? '').trim();
      const prompt = String(obj.prompt ?? '').trim();
      const depsRaw = Array.isArray(obj.depends_on) ? obj.depends_on : [];
      const dependsOn = depsRaw
        .map((d) => Number(d))
        .filter((n) => Number.isInteger(n) && n > 0 && n < stepIndex);
      if (!Number.isInteger(stepIndex) || stepIndex <= 0) continue;
      if (!title || !prompt) continue;
      normalized.push({ step_index: stepIndex, title, prompt, depends_on: dependsOn });
    }
  }

  if (normalized.length === 0) {
    normalized.push({
      step_index: 1,
      title: task.title.slice(0, 120) || 'Execute mission',
      prompt: task.prompt,
      depends_on: [],
    });
  }

  normalized.sort((a, b) => a.step_index - b.step_index);
  createMissionTaskSteps(task.id, normalized);
  upsertMissionTaskArtifact(task.id, 'plan', normalized.map((s) => `${s.step_index}. ${s.title}`).join('\n'), 'planner');
  return getMissionTaskSteps(task.id);
}

async function executeMissionDag(task: MissionTask, abortController: AbortController): Promise<{ ok: boolean; text?: string; error?: string }> {
  await ensureMissionPlan(task, abortController);

  while (hasPendingMissionSteps(task.id)) {
    if (abortController.signal.aborted) return { ok: false, error: 'aborted' };
    if (hasFailedMissionSteps(task.id)) return { ok: false, error: 'A mission step failed.' };

    const step = claimNextReadyMissionStep(task.id);
    if (!step) return { ok: false, error: 'No runnable steps (dependency cycle or missing prerequisites).' };

    const artifactBlock = summarizeArtifacts(task.id);
    const stepPrompt = [
      `[Mission task]\nTitle: ${task.title}`,
      `[Current step ${step.step_index}] ${step.title}\n${step.prompt}`,
      artifactBlock,
      'Execute this step and return concrete output only.',
    ].filter(Boolean).join('\n\n');

    const stepResult = await runAgent(
      stepPrompt,
      undefined,
      () => {},
      undefined,
      agentDefaultModel,
      abortController,
      undefined,
      agentMcpAllowlist,
    );

    if (stepResult.aborted) {
      completeMissionTaskStep(task.id, step.step_index, 'failed', null, 'Timed out');
      return { ok: false, error: 'Timed out while executing step.' };
    }

    const stepText = stepResult.text?.trim() || 'Step completed with no output.';
    completeMissionTaskStep(task.id, step.step_index, 'completed', stepText);
    upsertMissionTaskArtifact(task.id, `step-${step.step_index}-output`, stepText, 'executor', step.step_index);
  }

  if (hasFailedMissionSteps(task.id)) return { ok: false, error: 'A mission step failed.' };

  const steps = getMissionTaskSteps(task.id);
  const completedLines = steps
    .filter((s) => s.status === 'completed')
    .map((s) => `Step ${s.step_index} (${s.title}):\n${(s.result ?? '').slice(0, 5000)}`);

  const synthesisPrompt = `Synthesize the final mission result for the user.
Be concise and actionable.

MISSION:
${task.prompt}

STEP OUTPUTS:
${completedLines.join('\n\n')}`;

  const synth = await runAgent(
    synthesisPrompt,
    undefined,
    () => {},
    undefined,
    agentDefaultModel,
    abortController,
    undefined,
    agentMcpAllowlist,
  );
  if (synth.aborted) return { ok: false, error: 'Timed out while synthesizing mission result.' };

  let finalText = synth.text?.trim() || completedLines.join('\n\n') || 'Task completed.';
  upsertMissionTaskArtifact(task.id, 'draft-result', finalText, 'synthesizer');

  if (SUPERHUMAN_ENABLED) {
    const verifyPrompt = `You are a strict verifier.
Check if the draft result fully satisfies the mission request.

Return plain text ONLY in this format:
VERDICT: PASS|REVISE
FEEDBACK: <short actionable feedback>

MISSION:
${task.prompt}

DRAFT RESULT:
${finalText}`;

    const verify = await runAgent(
      verifyPrompt,
      undefined,
      () => {},
      undefined,
      SMART_ROUTING_CHEAP_MODEL,
      abortController,
      undefined,
      agentMcpAllowlist,
    );
    if (!verify.aborted && verify.text?.trim()) {
      const verdict = parseVerifierFeedback(verify.text);
      upsertMissionTaskArtifact(task.id, 'verification-feedback', verdict.feedback, 'verifier');
      if (verdict.revise) {
        const revisePrompt = `Revise the mission result using verifier feedback.
Return only the corrected final answer.

MISSION:
${task.prompt}

CURRENT RESULT:
${finalText}

VERIFIER FEEDBACK:
${verdict.feedback}`;
        const revised = await runAgent(
          revisePrompt,
          undefined,
          () => {},
          undefined,
          agentDefaultModel,
          abortController,
          undefined,
          agentMcpAllowlist,
        );
        if (!revised.aborted && revised.text?.trim()) {
          finalText = revised.text.trim();
        }
      }
    }
  }

  upsertMissionTaskArtifact(task.id, 'final-result', finalText, 'finalizer');
  return { ok: true, text: finalText };
}

async function runDueTasks(): Promise<void> {
  const tasks = getDueTasks(schedulerAgentId);

  if (tasks.length > 0) {
    logger.info({ count: tasks.length }, 'Running due scheduled tasks');
  }

  for (const task of tasks) {
    // In-memory guard: skip if already running in this process
    if (runningTaskIds.has(task.id)) {
      logger.warn({ taskId: task.id }, 'Task already running, skipping duplicate fire');
      continue;
    }

    // Compute next occurrence BEFORE executing so we can lock the task
    // in the DB immediately, preventing re-fire on subsequent ticks.
    const nextRun = computeNextRun(task.schedule);
    runningTaskIds.add(task.id);
    markTaskRunning(task.id, nextRun);

    logger.info({ taskId: task.id, prompt: task.prompt.slice(0, 60) }, 'Firing task');

    // Route through the message queue so scheduled tasks wait for any
    // in-flight user message to finish before running. This prevents
    // two Claude processes from hitting the same session simultaneously.
    const chatId = ALLOWED_CHAT_ID || 'scheduler';
    messageQueue.enqueue(chatId, async () => {
      const abortController = new AbortController();
      const timeout = setTimeout(() => abortController.abort(), TASK_TIMEOUT_MS);

      try {
        await sender(`Scheduled task running: "${task.prompt.slice(0, 80)}${task.prompt.length > 80 ? '...' : ''}"`);

        // Run as a fresh agent call (no session — scheduled tasks are autonomous)
        const result = await runAgent(task.prompt, undefined, () => {}, undefined, undefined, abortController, undefined, agentMcpAllowlist);
        clearTimeout(timeout);

        if (result.aborted) {
          const mins = Math.round(TASK_TIMEOUT_MS / 60000);
          updateTaskAfterRun(task.id, nextRun, `Timed out after ${mins} minutes`, 'timeout');
          await sender(`⏱ Task timed out after ${mins}m: "${task.prompt.slice(0, 60)}..." — killed.`);
          logger.warn({ taskId: task.id, timeoutMs: TASK_TIMEOUT_MS }, 'Task timed out');
          return;
        }

        const text = result.text?.trim() || 'Task completed with no output.';
        for (const chunk of splitMessage(formatForTelegram(text))) {
          await sender(chunk);
        }

        // Inject task output into the active chat session so user replies have context
        if (ALLOWED_CHAT_ID) {
          const activeSession = getSession(ALLOWED_CHAT_ID, schedulerAgentId);
          logConversationTurn(ALLOWED_CHAT_ID, 'user', `[Scheduled task]: ${task.prompt}`, activeSession ?? undefined, schedulerAgentId);
          logConversationTurn(ALLOWED_CHAT_ID, 'assistant', text, activeSession ?? undefined, schedulerAgentId);
        }

        updateTaskAfterRun(task.id, nextRun, text, 'success');

        logger.info({ taskId: task.id, nextRun }, 'Task complete, next run scheduled');
      } catch (err) {
        clearTimeout(timeout);
        const errMsg = err instanceof Error ? err.message : String(err);
        updateTaskAfterRun(task.id, nextRun, errMsg.slice(0, 500), 'failed');

        logger.error({ err, taskId: task.id }, 'Scheduled task failed');
        try {
          await sender(`❌ Task failed: "${task.prompt.slice(0, 60)}..." — ${errMsg.slice(0, 200)}`);
        } catch {
          // ignore send failure
        }
      } finally {
        runningTaskIds.delete(task.id);
      }
    });
  }

}

async function runDueMissionTasks(): Promise<boolean> {
  const mission = claimNextMissionTask(schedulerAgentId);
  if (!mission) return false;

  const missionKey = 'mission-' + mission.id;
  if (runningTaskIds.has(missionKey)) return false;
  runningTaskIds.add(missionKey);

  const isChat = mission.type === 'chat';
  const chatScope = isChat && mission.chat_id ? mission.chat_id : (ALLOWED_CHAT_ID || 'mission');

  logger.info(
    { missionId: mission.id, title: mission.title, type: mission.type, chatId: mission.chat_id },
    'Running mission task',
  );

  messageQueue.enqueue(chatScope, async () => {
    const abortController = new AbortController();
    const effectiveTimeout = mission.timeout_ms ?? TASK_TIMEOUT_MS;
    const timeoutMins = Math.round(effectiveTimeout / 60000);
    const timeout = setTimeout(() => abortController.abort(), effectiveTimeout);
    let missionEventStatus: 'completed' | 'failed' = 'completed';

    try {
      if (!isChat && SUPERHUMAN_ENABLED) {
        const dag = await executeMissionDag(mission, abortController);
        clearTimeout(timeout);
        if (!dag.ok) {
          const errMsg = dag.error || `Timed out after ${timeoutMins} minutes`;
          completeMissionTask(mission.id, null, 'failed', errMsg);
          missionEventStatus = 'failed';
          logger.warn({ missionId: mission.id, errMsg }, 'Mission DAG failed');
          try {
            await sender(`Mission task failed: "${mission.title}" — ${errMsg}`);
          } catch (sendErr) {
            logger.warn({ err: sendErr, missionId: mission.id }, 'Failed to send mission DAG failure notification');
          }
        } else {
          const text = dag.text?.trim() || 'Task completed with no output.';
          completeMissionTask(mission.id, text, 'completed');
          logger.info({ missionId: mission.id, type: mission.type }, 'Mission DAG completed');
          for (const chunk of splitMessage(formatForTelegram(text))) {
            await sender(chunk);
          }
          if (ALLOWED_CHAT_ID) {
            const activeSession = getSession(ALLOWED_CHAT_ID, schedulerAgentId);
            logConversationTurn(ALLOWED_CHAT_ID, 'user', '[Mission task: ' + mission.title + ']: ' + mission.prompt, activeSession ?? undefined, schedulerAgentId);
            logConversationTurn(ALLOWED_CHAT_ID, 'assistant', text, activeSession ?? undefined, schedulerAgentId);
          }
        }
      } else {
        // Build the prompt. Chat-type tasks get session, memory, and system prompt
        // so they behave like a proper conversational turn. Async tasks stay
        // stateless as they were before.
        let sessionId: string | undefined;
        let fullPrompt = mission.prompt;

        if (isChat && mission.chat_id) {
          sessionId = getSession(mission.chat_id, schedulerAgentId);
          const parts: string[] = [];
          if (agentSystemPrompt && !sessionId) {
            parts.push(`[Agent role — follow these instructions]\n${agentSystemPrompt}\n[End agent role]`);
          }
          try {
            const { contextText } = await buildMemoryContext(mission.chat_id, mission.prompt, schedulerAgentId);
            if (contextText) parts.push(contextText);
          } catch (memErr) {
            logger.warn({ err: memErr, chatId: mission.chat_id }, 'Memory context build failed; continuing without it');
          }
          parts.push(mission.prompt);
          fullPrompt = parts.join('\n\n');
        }

        const result = await runAgent(
          fullPrompt,
          sessionId,
          () => {},
          undefined,
          agentDefaultModel,
          abortController,
          undefined,
          agentMcpAllowlist,
        );
        clearTimeout(timeout);

        if (result.aborted) {
          completeMissionTask(mission.id, null, 'failed', `Timed out after ${timeoutMins} minutes`);
          missionEventStatus = 'failed';
          logger.warn({ missionId: mission.id, timeoutMs: effectiveTimeout, type: mission.type }, 'Mission task timed out');
          if (isChat && mission.chat_id) {
            // Chat-type timeouts surface through the SSE error channel so the
            // dashboard tab can show them inline — no Telegram relay.
            emitChatEvent({
              type: 'error',
              chatId: mission.chat_id,
              agentId: schedulerAgentId,
              content: `Agent "${schedulerAgentId}" timed out after ${timeoutMins} minutes.`,
            });
          } else {
            try {
              await sender('Mission task timed out: "' + mission.title + '"');
            } catch (sendErr) {
              // Sender can fail for Telegram API blips or chat-not-found. We
              // still want to see it so the user isn't silently unnotified.
              logger.warn({ err: sendErr, missionId: mission.id }, 'Failed to send mission timeout notification');
            }
          }
        } else {
          const text = result.text?.trim() || 'Task completed with no output.';
          completeMissionTask(mission.id, text, 'completed');
          logger.info({ missionId: mission.id, type: mission.type }, 'Mission task completed');

          if (isChat && mission.chat_id) {
            // Save both turns under this agent's id so history reads correctly
            // in the Mission Control tab. Skip Telegram relay — chat tasks are
            // dashboard-scoped.
            if (result.newSessionId) {
              setSession(mission.chat_id, result.newSessionId, schedulerAgentId);
            }
            const turnSession = result.newSessionId ?? sessionId;
            logConversationTurn(mission.chat_id, 'user', mission.prompt, turnSession, schedulerAgentId);
            logConversationTurn(mission.chat_id, 'assistant', text, turnSession, schedulerAgentId);
          } else {
            // Async mission: existing behavior — Telegram relay + ALLOWED_CHAT_ID log.
            for (const chunk of splitMessage(formatForTelegram(text))) {
              await sender(chunk);
            }
            if (ALLOWED_CHAT_ID) {
              const activeSession = getSession(ALLOWED_CHAT_ID, schedulerAgentId);
              logConversationTurn(ALLOWED_CHAT_ID, 'user', '[Mission task: ' + mission.title + ']: ' + mission.prompt, activeSession ?? undefined, schedulerAgentId);
              logConversationTurn(ALLOWED_CHAT_ID, 'assistant', text, activeSession ?? undefined, schedulerAgentId);
            }
          }
        }
      }

      emitChatEvent({
        type: 'mission_update',
        chatId: chatScope,
        agentId: schedulerAgentId,
        content: JSON.stringify({
          id: mission.id,
          status: missionEventStatus,
          title: mission.title,
          type: mission.type,
        }),
      });
    } catch (err) {
      clearTimeout(timeout);
      const errMsg = err instanceof Error ? err.message : String(err);
      completeMissionTask(mission.id, null, 'failed', errMsg.slice(0, 500));
      logger.error({ err, missionId: mission.id }, 'Mission task failed');
    } finally {
      runningTaskIds.delete(missionKey);
    }
  });
  return true;
}

export function computeNextRun(cronExpression: string): number {
  const interval = CronExpressionParser.parse(cronExpression);
  return Math.floor(interval.next().getTime() / 1000);
}
