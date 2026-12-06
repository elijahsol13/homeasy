import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Tokenizer } from '@huggingface/tokenizers';
import assets from './tokenizer-assets.json';

type TokenizerFamily = keyof typeof assets;
const models: Record<string, TokenizerFamily> = {
  'qwen/qwen3.8-27b': 'qwen',
  'openai/gpt-oss-20b': 'oss',
  'openai/gpt-oss-120b': 'oss',
};

// Observed provider overhead was 17 (Qwen) or 102 (GPT-OSS) tokens on the
// SHA-verified benchmark. Leave ample room for chat framing and JSON mode.
const GROQ_CHAT_ALLOWANCE = 512;
const tokenizers = new Map<string, Tokenizer>();

function loadTokenizer(family: TokenizerFamily): Tokenizer {
  const directory = resolve(process.env.AI_TOKENIZER_DIR ?? 'data/ai-tokenizers', family);
  const cached = tokenizers.get(directory);
  if (cached) return cached;

  const readAsset = (filename: keyof typeof assets.qwen.files): object => {
    const contents = readFileSync(resolve(directory, filename));
    if (createHash('sha256').update(contents).digest('hex') !== assets[family].files[filename]) {
      throw new Error('Unexpected AI tokenizer checksum');
    }
    return JSON.parse(contents.toString('utf8')) as object;
  };
  const tokenizer = new Tokenizer(readAsset('tokenizer.json'), readAsset('tokenizer_config.json'));
  tokenizers.set(directory, tokenizer);
  return tokenizer;
}

/** Shared text reservation for the router and offline benchmark preflight. */
export function estimateAiInputTokens(provider: string, model: string, systemPrompt: string, userPrompt: string): number {
  const bytes = Buffer.byteLength(systemPrompt + userPrompt, 'utf8');
  const family = provider === 'groq' ? models[model] : undefined;
  if (!family) return Math.ceil(bytes / 2);

  try {
    const tokenizer = loadTokenizer(family);
    return tokenizer.encode(systemPrompt, { add_special_tokens: false }).ids.length
      + tokenizer.encode(userPrompt, { add_special_tokens: false }).ids.length
      + GROQ_CHAT_ALLOWANCE;
  } catch {
    // Missing/corrupt assets or an unsupported tokenizer input must never
    // lower the reservation. One token per UTF-8 byte is the safe fallback.
    return bytes + GROQ_CHAT_ALLOWANCE;
  }
}
