import { readFile } from 'node:fs/promises';
import { Language, Parser } from 'web-tree-sitter';

export async function grammars() {
  await Parser.init();
  async function load(name: string) {
    const wasm = new URL('../wasm/tree-sitter-' + name + '.wasm', import.meta.url);
    return Language.load(await readFile(wasm));
  }
  return { ts: await load('typescript'), tsx: await load('tsx') };
}
