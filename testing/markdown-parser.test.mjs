import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseInlineMarkdown,
  parseMarkdownBlocks,
  sanitizeMarkdownHref,
} from '../apps/web/src/features/ai-assistant/markdown-parser.ts';

test('parses ATX headings, blockquotes, horizontal rules, and AssistantChatGuard callouts', () => {
  const input = [
    '### Bottleneck summary',
    '',
    '> **Loadpilot metric granularity note:** Loadpilot records aggregate HTTP percentiles.',
    '> Check `p95` and `p99` separately.',
    '',
    '---',
    '',
    'Normal paragraph after rule.',
  ].join('\n');

  const blocks = parseMarkdownBlocks(input);
  assert.equal(blocks.length, 4);
  assert.deepEqual(blocks[0], { kind: 'heading', level: 3, text: 'Bottleneck summary' });
  assert.equal(blocks[1].kind, 'blockquote');
  if (blocks[1].kind === 'blockquote') {
    assert.equal(blocks[1].blocks.length, 1);
    assert.equal(blocks[1].blocks[0].kind, 'paragraph');
  }
  assert.deepEqual(blocks[2], { kind: 'hr' });
  assert.deepEqual(blocks[3], { kind: 'paragraph', text: 'Normal paragraph after rule.' });
});

test('parses GFM pipe tables with alignments and escaped pipes inside code', () => {
  const input = [
    '| Metric | Observed | Threshold |',
    '| :--- | :---: | ---: |',
    '| **P95 latency** | `53.74 ms` | <= 1 ms |',
    '| Expression | `a | b` | Pass |',
  ].join('\n');

  const blocks = parseMarkdownBlocks(input);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, 'table');
  if (blocks[0].kind === 'table') {
    assert.deepEqual(blocks[0].headers, ['Metric', 'Observed', 'Threshold']);
    assert.deepEqual(blocks[0].alignments, ['left', 'center', 'right']);
    assert.deepEqual(blocks[0].rows, [
      ['**P95 latency**', '`53.74 ms`', '<= 1 ms'],
      ['Expression', '`a | b`', 'Pass'],
    ]);
  }
});

test('preserves ordered list numbering across nested sub-bullets and loose spacing', () => {
  const input = [
    '1. First diagnostic check',
    '   - Inspect `p95` spike',
    '   - Inspect downstream latency',
    '',
    '2. Second diagnostic check',
    '3. Third diagnostic check',
  ].join('\n');

  const blocks = parseMarkdownBlocks(input);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, 'list');
  if (blocks[0].kind === 'list') {
    assert.equal(blocks[0].ordered, true);
    assert.equal(blocks[0].start, 1);
    assert.equal(blocks[0].items.length, 3);
    assert.equal(blocks[0].items[0].text, 'First diagnostic check');
    assert.equal(blocks[0].items[0].children.length, 1);
    assert.equal(blocks[0].items[0].children[0].ordered, false);
    assert.equal(blocks[0].items[0].children[0].items.length, 2);
    assert.equal(blocks[0].items[1].text, 'Second diagnostic check');
    assert.equal(blocks[0].items[2].text, 'Third diagnostic check');
  }
});

test('handles indented code fences and annotated language tags without runaway capture', () => {
  const input = [
    '  ```ts title="check.js"',
    '  export default function () {',
    '    return true;',
    '  }',
    '  ```',
    '',
    'Paragraph after indented fence must not be swallowed.',
  ].join('\n');

  const blocks = parseMarkdownBlocks(input);
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0], {
    kind: 'code',
    lang: 'ts',
    content: 'export default function () {\n  return true;\n}',
  });
  assert.deepEqual(blocks[1], {
    kind: 'paragraph',
    text: 'Paragraph after indented fence must not be swallowed.',
  });
});

test('parses recursive inline emphasis, inline code inside bold, strikethrough, and safe links', () => {
  const nodes = parseInlineMarkdown(
    'Check **`p95`** with __strict__ bounds, *transient* jitter, _steady_ rate, ~~old~~, and [Run evidence](/experiments/monitor/?run=abc).',
  );
  assert.deepEqual(nodes, [
    { kind: 'text', value: 'Check ' },
    { kind: 'strong', children: [{ kind: 'code', value: 'p95' }] },
    { kind: 'text', value: ' with ' },
    { kind: 'strong', children: [{ kind: 'text', value: 'strict' }] },
    { kind: 'text', value: ' bounds, ' },
    { kind: 'em', children: [{ kind: 'text', value: 'transient' }] },
    { kind: 'text', value: ' jitter, ' },
    { kind: 'em', children: [{ kind: 'text', value: 'steady' }] },
    { kind: 'text', value: ' rate, ' },
    { kind: 'del', children: [{ kind: 'text', value: 'old' }] },
    { kind: 'text', value: ', and ' },
    { kind: 'link', label: [{ kind: 'text', value: 'Run evidence' }], href: '/experiments/monitor/?run=abc', external: false },
    { kind: 'text', value: '.' },
  ]);
});

test('does not corrupt snake_case Prometheus or enum metric identifiers', () => {
  const nodes = parseInlineMarkdown('Inspect k6_http_req_duration_p95_ms and CPU_USAGE_MILLICORES directly.');
  assert.deepEqual(nodes, [
    { kind: 'text', value: 'Inspect k6_http_req_duration_p95_ms and CPU_USAGE_MILLICORES directly.' },
  ]);
});

test('rejects unsafe link protocols and treats raw HTML as plain text', () => {
  assert.equal(sanitizeMarkdownHref('javascript:alert(1)'), null);
  assert.equal(sanitizeMarkdownHref('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeMarkdownHref('//evil.example/phish'), null);
  assert.deepEqual(sanitizeMarkdownHref('/experiments/'), { href: '/experiments/', external: false });
  assert.deepEqual(sanitizeMarkdownHref('#evidence-1'), { href: '#evidence-1', external: false });
  assert.deepEqual(sanitizeMarkdownHref('https://grafana.com/docs/k6/'), { href: 'https://grafana.com/docs/k6/', external: true });

  const nodes = parseInlineMarkdown('[click](javascript:alert(1)) and <img src=x onerror=alert(1)>');
  assert.deepEqual(nodes, [
    { kind: 'text', value: 'click and <img src=x onerror=alert(1)>' },
  ]);
});
