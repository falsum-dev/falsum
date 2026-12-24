import { Parser } from 'web-tree-sitter';
import { Utf8ToUtf16IndexTable } from '../packages/core/src/utf8-index.ts';
import { grammars } from '../packages/replay/src/grammars.ts';

async function main(): Promise<void> {
  const { ts: tsLang, tsx: tsxLang } = await grammars();

  // Deliberately include 4-byte emoji + 3-byte em-dash + 2-byte Cyrillic before the assertion
  const sampleTs = [
    '// 🚀 Тест — проверка UTF-8 / UTF-16 смещения',
    'it.skip("should verify billing", () => {',
    '  expect(true).toBe(true);',
    '});',
  ].join('\n');

  const parser = new Parser();
  try {
    parser.setLanguage(tsLang);
    const tree = parser.parse(sampleTs);
    if (!tree || tree.rootNode.hasError) {
      throw new Error('TypeScript parse failed or returned syntax errors');
    }

    // 1) Verify web-tree-sitter (JS WASM) returns UTF-16 indices matching String.prototype.slice()
    const callNodes = tree.rootNode
      .descendantsOfType('call_expression')
      .filter((node): node is NonNullable<typeof node> => node !== null);

    const expectNode = callNodes.find((n) => n.text === 'expect(true).toBe(true)');
    if (!expectNode) {
      throw new Error('Could not find expect(true).toBe(true) AST node');
    }
    const directSlice = sampleTs.slice(expectNode.startIndex, expectNode.endIndex);
    if (directSlice !== 'expect(true).toBe(true)') {
      throw new Error(`web-tree-sitter UTF-16 index mismatch: got ${JSON.stringify(directSlice)}`);
    }

    // 2) Verify Utf8ToUtf16IndexTable maps true UTF-8 byte offsets (e.g. git/native parsers) accurately
    const utf8Bytes = new TextEncoder().encode(sampleTs);
    const needleUtf8 = new TextEncoder().encode('expect(true).toBe(true)');
    const startByte = Buffer.from(utf8Bytes).indexOf(Buffer.from(needleUtf8));
    if (startByte < 0) throw new Error('UTF-8 needle not found');
    const indexTable = new Utf8ToUtf16IndexTable(sampleTs);
    const mappedSlice = indexTable.slice(sampleTs, startByte, startByte + needleUtf8.byteLength);
    if (mappedSlice !== 'expect(true).toBe(true)') {
      throw new Error(`Utf8ToUtf16IndexTable mismatch: got ${JSON.stringify(mappedSlice)}`);
    }

    tree.delete();

    // 3) Verify TSX grammar loads and parses cleanly
    parser.setLanguage(tsxLang);
    const tsxTree = parser.parse('export const Badge = () => <span>⊥ Falsum</span>;');
    if (!tsxTree || tsxTree.rootNode.hasError) {
      throw new Error('TSX parse failed or returned syntax errors');
    }
    tsxTree.delete();

    console.log(
      'OK: web-tree-sitter (ABI 15, UTF-16 indices) + TypeScript/TSX WASM + Utf8ToUtf16IndexTable verified on Node',
      process.version,
    );
  } finally {
    parser.delete();
  }
}

await main();
