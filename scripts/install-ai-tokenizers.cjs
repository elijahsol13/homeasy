// Install only pinned public tokenizer assets; no API keys or listing data.
const { createHash, randomUUID } = require('node:crypto');
const { mkdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const assets = require('../src/modules/ai/tokenizer-assets.json');

const destination = resolve(process.env.AI_TOKENIZER_DIR ?? 'data/ai-tokenizers');
const source = process.argv.find((arg) => arg.startsWith('--from='))?.slice('--from='.length);
const digest = (contents) => createHash('sha256').update(contents).digest('hex');

async function main() {
  for (const [family, { repository, revision, files }] of Object.entries(assets)) {
    const directory = resolve(destination, family);
    await mkdir(directory, { recursive: true });
    for (const [filename, expected] of Object.entries(files)) {
      const target = resolve(directory, filename);
      const existing = await readFile(target).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (existing && digest(existing) === expected) continue;
      let contents;
      if (source) {
        contents = await readFile(resolve(source, family, filename));
      } else {
        const response = await fetch(`https://huggingface.co/${repository}/resolve/${revision}/${filename}`, {
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok) throw new Error(`Tokenizer download failed: HTTP ${response.status}`);
        contents = Buffer.from(await response.arrayBuffer());
      }
      if (digest(contents) !== expected) throw new Error(`Tokenizer checksum mismatch: ${family}/${filename}`);
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, contents, { flag: 'wx', mode: 0o644 });
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    console.log(`Verified ${family} tokenizer assets`);
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
