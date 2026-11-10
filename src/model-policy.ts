// These are model-family identifiers, not a guarantee about a model's behaviour or licensing.
const CHINESE_FAMILY = /(?:^|[^a-z0-9])(?:mimo|glm|chatglm|qwen|qwq|deepseek|kimi|moonshot|minimax|hunyuan|yi|ernie|doubao|seed|step|baichuan|internlm)(?:[^a-z]|$)/i;
const CLOSED_FAMILY = /(?:^|[^a-z0-9])(?:claude|anthropic|openai|chatgpt|gpt|gemini|google|o[134](?:-mini|-pro)?)(?:[^a-z0-9]|$)/i;

export function primaryModelRestriction(model: string, fallbackEnabled: boolean, override: boolean): string | undefined {
	if (!fallbackEnabled || override) return undefined;
	if (CLOSED_FAMILY.test(model)) {
		return "This is a recognised closed-model family. Refusal fallback may not work with it.";
	}
	if (!CHINESE_FAMILY.test(model)) {
		return "Refusal fallback defaults to recognised Chinese model families (MiMo, GLM, Qwen, DeepSeek, Kimi, MiniMax and similar). This model is not recognised.";
	}
	return undefined;
}

export const FALLBACK_ACKNOWLEDGEMENT = "I understand that refusal fallback might not work with these models.";
export const MODEL_MATCH_GUIDANCE = "Choose an uncensored fallback of similar model size, reasoning ability, tool support and writing style to the primary model. A small or stylistically different model may break the handoff. Model names and /models metadata cannot prove size or compatibility; check the model cards. A provider listing a model does not prove it is uncensored.";
