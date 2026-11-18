/**
 * 结构化输出的 OpenClaw 接法：**填充层 + 同会话修正**，没有原生 schema 通道。
 *
 * Gateway 的主会话 RPC（`sessions.create` / `chat.send` / `AgentParams`）没有 `outputSchema` 一址；
 * 只有子智能体的 `swarmOutputSchema`。因此：
 *   · 首轮把 schema 约束追加在调用方提示词之后（`buildStructuredOutputInstruction`）；
 *   · 骨架的修正轮通过 `TurnStart.continue` 走**同一个 session** 的 `chat.send`（`buildStructuredOutputFeedback`），
 *     模型保留工作区与自己的上一轮答复，只改形状；
 *   · `applied.structuredOutput` 恒 `false`（填充层不是原生通道，契约允许这种「保证强度不同、
 *     交付契约相同」的接法）。
 */
import type { TurnStart } from '../../turn';
import { asSchemaObject, buildStructuredOutputInstruction } from '../../structured-output';

/** 首轮提示词：有 schema 就追加一段中性约束；没有就原样返回 */
export function openClawPromptWithSchema(prompt: string, outputSchema: unknown): string {
  if (asSchemaObject(outputSchema) === null) return prompt;
  return `${prompt}${buildStructuredOutputInstruction(outputSchema)}`;
}

/** 修正轮：同一 session 的下一轮 `chat.send` 由 `index.ts` 的 `continue` 实现；这里只标类型 */
export type OpenClawContinue = TurnStart['continue'];
