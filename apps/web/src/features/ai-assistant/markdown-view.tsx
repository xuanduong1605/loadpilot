'use client';

import Link from 'next/link';
import { Fragment, useState, type ReactNode } from 'react';
import {
  parseInlineMarkdown,
  parseMarkdownBlocks,
  type InlineNode,
  type ListBlock,
  type MarkdownBlock,
} from './markdown-parser';
import styles from './assistant.module.css';

function renderInlineNodes(nodes: InlineNode[], keyPrefix = 'in'): ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.kind) {
      case 'text':
        return <Fragment key={key}>{node.value}</Fragment>;
      case 'code':
        return <code key={key} className={styles.mdInlineCode}>{node.value}</code>;
      case 'strong':
        return <strong key={key}>{renderInlineNodes(node.children, key)}</strong>;
      case 'em':
        return <em key={key}>{renderInlineNodes(node.children, key)}</em>;
      case 'del':
        return <del key={key}>{renderInlineNodes(node.children, key)}</del>;
      case 'link':
        if (!node.external && node.href.startsWith('/')) {
          return (
            <Link key={key} href={node.href} className={styles.mdLink}>
              {renderInlineNodes(node.label, key)}
            </Link>
          );
        }
        return (
          <a
            key={key}
            href={node.href}
            className={styles.mdLink}
            {...(node.external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
          >
            {renderInlineNodes(node.label, key)}
          </a>
        );
    }
  });
}

function renderInline(text: string, keyPrefix = 'in'): ReactNode[] {
  return renderInlineNodes(parseInlineMarkdown(text), keyPrefix);
}

function CodeBlock({ lang, content }: { lang: string; content: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch { /* Clipboard unavailable */ }
  }

  return (
    <div className={styles.mdCodeBlock}>
      <div className={styles.mdCodeHead}>
        <span>{lang || 'code'}</span>
        <button
          type="button"
          className={styles.mdCopyBtn}
          onClick={() => void copy()}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className={styles.mdCodePre}>
        <code>{content}</code>
      </pre>
    </div>
  );
}

function renderListBlock(block: ListBlock, key: string): ReactNode {
  const Tag = block.ordered ? 'ol' : 'ul';
  const startProp = block.ordered && block.start !== 1 ? { start: block.start } : {};
  return (
    <Tag key={key} className={styles.mdList} {...startProp}>
      {block.items.map((item, itemIdx) => (
        <li key={`${key}-li-${itemIdx}`}>
          {renderInline(item.text, `${key}-li-${itemIdx}`)}
          {item.children.map((child, childIdx) => renderListBlock(child, `${key}-li-${itemIdx}-c-${childIdx}`))}
        </li>
      ))}
    </Tag>
  );
}

function renderBlocks(blocks: MarkdownBlock[], keyPrefix = 'blk'): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (block.kind) {
      case 'heading':
        return (
          <p
            key={key}
            className={index === 0 ? `${styles.mdHeading} ${styles.mdParagraphFirst}` : styles.mdHeading}
            data-level={block.level}
          >
            {renderInline(block.text, key)}
          </p>
        );
      case 'code':
        return <CodeBlock key={key} lang={block.lang} content={block.content} />;
      case 'blockquote':
        return (
          <blockquote key={key} className={styles.mdQuote}>
            {renderBlocks(block.blocks, `${key}-q`)}
          </blockquote>
        );
      case 'hr':
        return <hr key={key} className={styles.mdHr} />;
      case 'table':
        return (
          <div key={key} className={styles.mdTableWrap}>
            <table className={styles.mdTable}>
              <thead>
                <tr>
                  {block.headers.map((header, colIdx) => (
                    <th
                      key={`${key}-h-${colIdx}`}
                      style={block.alignments[colIdx] ? { textAlign: block.alignments[colIdx]! } : undefined}
                    >
                      {renderInline(header, `${key}-h-${colIdx}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIdx) => (
                  <tr key={`${key}-r-${rowIdx}`}>
                    {row.map((cell, colIdx) => (
                      <td
                        key={`${key}-r-${rowIdx}-c-${colIdx}`}
                        style={block.alignments[colIdx] ? { textAlign: block.alignments[colIdx]! } : undefined}
                      >
                        {renderInline(cell, `${key}-r-${rowIdx}-c-${colIdx}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'list':
        return renderListBlock(block, key);
      case 'paragraph':
        return (
          <p key={key} className={index === 0 ? `${styles.mdParagraph} ${styles.mdParagraphFirst}` : styles.mdParagraph}>
            {renderInline(block.text, key)}
          </p>
        );
    }
  });
}

/** Pure React sanitized Markdown renderer (no raw HTML injection). */
export function SanitizedMarkdown({
  text,
  className,
  inline = false,
}: {
  text: string;
  className?: string;
  inline?: boolean;
}) {
  if (inline) {
    return <span className={className}>{renderInline(text, 'inline')}</span>;
  }
  const blocks = parseMarkdownBlocks(text);
  return (
    <div className={className}>
      {renderBlocks(blocks)}
    </div>
  );
}
