/**
 * Big Book HTML Reader
 *
 * Parallel reader for native text selection. Keeps the existing BigBookReader
 * available as the Classic fallback while this path proves out range highlights.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, BackHandler, Modal, PixelRatio, Platform, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView, initialWindowMetrics, useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView, WebViewMessageEvent } from 'react-native-webview';
import * as Clipboard from 'expo-clipboard';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Bookmark as BookmarkIcon, ChevronLeft, ChevronRight, Maximize2 } from 'lucide-react-native';
import { useReadingSize } from '@/hooks/use-reading-size';
import { ReadingSizeSheet } from '@/components/ReadingSizeSheet';
import { useBigBookContent } from '@/hooks/use-bigbook-content';
import { useBigBookBookmarks } from '@/hooks/use-bigbook-bookmarks';
import { useBigBookHighlights } from '@/hooks/use-bigbook-highlights';
import { getChapterMeta } from '@/constants/bigbook-v2/metadata';
import { formatPageNumber, isPageMarker } from '@/lib/bigbook-page-utils';
import { BigBookHighlight, BigBookParagraph, HighlightColor } from '@/types/bigbook-v2';
import { HighlightEditMenu } from './HighlightEditMenu';
import { colors as lightColors, semanticColors, fontFamily, type Tokens } from '@/constants/designTokens';
import { useTokens, useThemedStyles } from '@/hooks/useTokens';
import { logEvent } from '@/lib/analytics';
import { useReadingTime } from '@/hooks/useReadingTime';

// iOS carries our Highlight inside Apple's own selection menu (Copy, Look Up,
// Translate...) rather than drawing a toolbar of its own: a patched
// react-native-webview inserts each menuItem into the system edit menu. Android
// has no such menu to join -- setting menuItems there REPLACES the whole
// selection bar -- so it keeps the in-page toolbar and an empty menuItems list.
const USE_NATIVE_SELECTION_MENU = Platform.OS === 'ios';
// The label is the whole visible item in Apple's edit menu. A coloured dot reads
// far faster than the word among Apple's own monochrome items. The key, not the
// label, builds the native selector, so this is safe to change over the air.
const NATIVE_MENU_ITEMS = [{ key: 'highlight', label: '\u{1F7E1}' }];
const NO_MENU_ITEMS: { key: string; label: string }[] = [];

const PAPER = '#FCFBF8';        // header/chrome
const READING_BG = '#FFFFFF';   // the text reading surface
const HIGHLIGHT_COLOR = HighlightColor.YELLOW;
const HL_FILL = '#FCE9A8';
// Dark reading surface is near-black, where a low-opacity teal highlight reads
// as gray. Orange stays legibly "highlighted" against the dark paper.
const HL_ORANGE = '251,146,60'; // #FB923C, as rgb parts for rgba() opacity tuning

// Reading-surface palette injected into the book HTML. Light is the original
// paper look; dark is the handoff's dark reading surface.
type ReaderPalette = {
  paper: string; ink: string; inkSecondary: string; muted: string; divider: string;
  accentInk: string; hlFill: string; searchHit: string; toolbarBg: string; toolbarBorder: string;
  colorScheme: 'light' | 'dark';
};
const READER_PALETTES: Record<'light' | 'dark', ReaderPalette> = {
  light: {
    paper: READING_BG, ink: semanticColors.light.text, inkSecondary: semanticColors.light.textSecondary,
    muted: semanticColors.light.textMuted,
    divider: semanticColors.light.divider, accentInk: lightColors.steelDark, hlFill: HL_FILL,
    // Search landing needs to be spottable mid-page — primarySoft (pale teal)
    // vanished into the paper. Periwinkle 300 matches Literature's accent family.
    searchHit: lightColors.secondaryLight, toolbarBg: 'rgba(255,255,255,0.99)',
    toolbarBorder: 'rgba(0,0,0,0.06)', colorScheme: 'light',
  },
  dark: {
    paper: '#101216', ink: '#F4F4F6', inkSecondary: '#C7C8CD', muted: '#C7C8CD',
    divider: 'rgba(255,255,255,0.10)', accentInk: '#4FB3AC',
    // Same visibility problem in dark: low-opacity teal read as gray. Periwinkle
    // (dark family base #B197E4) stays clearly purple on the near-black paper.
    hlFill: `rgba(${HL_ORANGE},0.50)`, searchHit: 'rgba(177,151,228,0.45)',
    toolbarBg: 'rgba(28,30,36,0.99)', toolbarBorder: 'rgba(255,255,255,0.10)',
    colorScheme: 'dark',
  },
};
const HINT_SEEN_KEY = 'bb_highlight_hint_seen';

// A reading spot, good across a reflow: the paragraph under the viewport top
// and how far into it (0–1 of its own height) we are. The host passes it
// between reader instances — pane ⇄ full screen, and the fold's compact Modal
// ⇄ the expanded pane — so changing presentation keeps your place instead of
// dropping you at the top of the chapter.
export type ReaderAnchor = { chapterId: string; paragraphId: string; offset: number };

interface BigBookHtmlReaderProps {
  visible: boolean;
  initialChapterId: string;
  scrollToPage?: number | null;
  scrollToParagraphId?: string | null;
  searchTerm?: string | null;
  onClose: () => void;
  // 3.5 wide layouts: render inline as the Big Book detail pane instead of a
  // full-screen Modal. Embedded drops the close button (the Contents list is
  // visible beside the pane) and the Android back-press hijack.
  embedded?: boolean;
  // Fires whenever the displayed chapter changes (initial load and the
  // footer's Prev/Next), so the Contents list can track the selection.
  onChapterChange?: (chapterId: string) => void;
  // Embedded only: offered as an expand-to-full-screen control in the action
  // row (the wide layouts' "the pane is the content, expand takes it over").
  onExpand?: () => void;
  // The spot to open at, when the host has one to hand over (the reader this
  // one replaces, or hands back to). Read on mount, and adopted later if the
  // host passes a newer one — that's the full-screen reader closing and
  // returning its place to the pane behind it.
  resumeAnchor?: ReaderAnchor | null;
  // Reports the reading spot as it moves, so the host can hand it on.
  onAnchorChange?: (anchor: ReaderAnchor | null) => void;
}

type WebMessage =
  | { type: 'page'; pageNumber: number; pid?: string | null; offset?: number }
  | { type: 'selection'; paragraphId: string; startOffset: number; endOffset: number; text: string }
  | { type: 'selectionRanges'; text: string; ranges: Array<{ paragraphId: string; startOffset: number; endOffset: number }> }
  | { type: 'selectionAction'; action: 'highlight' | 'copy' | 'share'; text: string; ranges: Array<{ paragraphId: string; startOffset: number; endOffset: number }> }
  | { type: 'highlightAction'; action: 'delete' | 'note' | 'copy'; highlightId: string }
  | { type: 'unsupportedSelection'; reason: string };

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function plainTextForOffsets(text: string): string {
  return text.replace(/(\*([^*]+)\*|_([^_]+)_)/g, (_match, _all, asteriskText, underscoreText) => asteriskText || underscoreText);
}

function renderInlineMarkdown(text: string): string {
  const escaped = escapeHtml(text);
  return escaped.replace(/(\*([^*]+)\*|_([^_]+)_)/g, (_match, _all, asteriskText, underscoreText) => {
    return `<em>${asteriskText || underscoreText}</em>`;
  });
}

function renderMarkdownTable(text: string): string | null {
  const lines = text.trim().split('\n').filter(Boolean);
  if (lines.length < 3 || !lines.every((line) => line.trim().startsWith('|'))) return null;

  const rows = lines.map((line) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()));
  const separator = rows[1];
  if (!separator.every((cell) => /^[—-]+$/.test(cell.replace(/:/g, '')))) return null;

  const header = `<tr>${rows[0].map((cell) => `<th>${renderInlineMarkdown(cell)}</th>`).join('')}</tr>`;
  const body = rows.slice(2)
    .map((row) => `<tr>${row.map((cell) => `<td>${renderInlineMarkdown(cell)}</td>`).join('')}</tr>`)
    .join('');
  return `<table><thead>${header}</thead><tbody>${body}</tbody></table>`;
}

function renderParagraph(paragraph: BigBookParagraph, useRoman: boolean, isPageBreak: boolean, fontSize: number, lineHeight: number): string {
  if (isPageMarker(paragraph.content)) return '';

  const pageMarker = isPageBreak
    ? `<div class="page-marker"><span></span><strong>PAGE ${formatPageNumber(paragraph.pageNumber, useRoman)}</strong><span></span></div>`
    : '';
  const table = renderMarkdownTable(paragraph.content);
  if (table) {
    return `${pageMarker}<div class="bb-table-wrap" data-page="${paragraph.pageNumber}" style="font-size:${fontSize}px;line-height:${lineHeight}px">${table}</div>`;
  }
  const text = renderInlineMarkdown(paragraph.content).replace(/\n/g, '<br />');
  const isVerse = paragraph.content.includes('\n') && !paragraph.content.includes('|');
  const isNumbered = /^(\d{1,2}\.\s)/s.test(paragraph.content);
  const isLettered = /^(\([a-z]\)\s)/s.test(paragraph.content);
  const classes = ['bb-paragraph', isVerse ? 'verse' : '', isNumbered ? 'numbered' : '', isLettered ? 'lettered' : '', paragraph.isItalic ? 'italic' : '']
    .filter(Boolean)
    .join(' ');

  return `${pageMarker}<p class="${classes}" data-pid="${escapeHtml(paragraph.id)}" data-page="${paragraph.pageNumber}" style="font-size:${fontSize}px;line-height:${lineHeight}px">${text}</p>`;
}

function sentenceRanges(text: string): Array<{ start: number; end: number }> {
  const plain = plainTextForOffsets(text);
  const regex = /[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g;
  const ranges: Array<{ start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(plain)) !== null) {
    const raw = match[0];
    const leading = raw.match(/^\s*/)?.[0].length ?? 0;
    const trailing = raw.match(/\s*$/)?.[0].length ?? 0;
    ranges.push({
      start: match.index + leading,
      end: match.index + raw.length - trailing,
    });
  }
  return ranges;
}

function buildHtml(params: {
  paragraphs: BigBookParagraph[];
  highlights: BigBookHighlight[];
  fontSize: number;
  lineHeight: number;
  useRoman: boolean;
  scrollToPage?: number | null;
  scrollToParagraphId?: string | null;
  searchTerm?: string | null;
  // Where the reader was reading when this document was last built — see
  // ReaderAnchor. Takes precedence over the scrollTo* landings, which belong
  // to the open that started the session, not to this rebuild.
  resumeParagraphId?: string | null;
  resumeOffset?: number | null;
  // True where the system edit menu carries our actions (iOS), so the in-page
  // toolbar stays hidden and the selection is read on demand instead.
  nativeSelectionMenu: boolean;
  pal: ReaderPalette;
}) {
  const pal = params.pal;
  const resumeJs = params.resumeParagraphId
    ? `window.__scrollToAnchor(${JSON.stringify(params.resumeParagraphId)}, ${params.resumeOffset ?? 0});`
    : '';
  const body = params.paragraphs
    .map((paragraph, index) => {
      const prev = index > 0 ? params.paragraphs[index - 1] : null;
      return renderParagraph(paragraph, params.useRoman, index === 0 || (!!prev && prev.pageNumber !== paragraph.pageNumber), params.fontSize, params.lineHeight);
    })
    .join('\n');

  const paragraphById = new Map(params.paragraphs.map((paragraph) => [paragraph.id, paragraph]));
  const rangeHighlights = params.highlights
    .map((h) => {
      if (h.startOffset !== undefined && h.endOffset !== undefined) {
        return {
          id: h.id,
          groupId: h.groupId,
          paragraphId: h.paragraphId,
          startOffset: h.startOffset,
          endOffset: h.endOffset,
          color: h.color,
        };
      }
      if (h.sentenceIndex !== undefined) {
        const paragraph = paragraphById.get(h.paragraphId);
        const range = paragraph ? sentenceRanges(paragraph.content)[h.sentenceIndex] : undefined;
        if (range) {
          return {
            id: h.id,
            groupId: h.groupId,
            paragraphId: h.paragraphId,
            startOffset: range.start,
            endOffset: range.end,
            color: h.color,
          };
        }
      }
      return null;
    })
    .filter((h): h is { id: string; groupId?: string; paragraphId: string; startOffset: number; endOffset: number; color: HighlightColor } => h !== null)
    .map((h) => ({
      id: h.id,
      groupId: h.groupId,
      paragraphId: h.paragraphId,
      startOffset: h.startOffset,
      endOffset: h.endOffset,
      color: h.color,
    }));

  return `<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<style>
  :root { color-scheme: ${pal.colorScheme}; }
  html, body { margin: 0; padding: 0; background: ${pal.paper}; color: ${pal.ink}; -webkit-text-size-adjust: none; }
  body { font-family: Georgia, "Times New Roman", serif; padding: 16px 26px 36px; user-select: text; -webkit-user-select: text; }
  .chapter-label { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 10.5px; line-height: 15px; letter-spacing: 1.6px; text-transform: uppercase; color: ${pal.accentInk}; font-weight: 700; margin: 0 0 16px; }
  .bb-paragraph { margin: 0 0 18px; letter-spacing: 0; }
  .bb-paragraph.verse { margin-left: 24px; font-style: italic; }
  .bb-paragraph.italic { font-style: italic; }
  .bb-paragraph.numbered, .bb-paragraph.lettered { padding-left: 18px; text-indent: -18px; }
  .bb-table-wrap { width: 100%; overflow-x: auto; margin: 0 0 22px; -webkit-overflow-scrolling: touch; }
  .bb-table-wrap table { width: 100%; min-width: 560px; border-collapse: collapse; font: inherit; }
  .bb-table-wrap th, .bb-table-wrap td { border: 1px solid ${pal.divider}; padding: 10px 11px; text-align: left; vertical-align: top; }
  .bb-table-wrap th { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 0.72em; line-height: 1.35; letter-spacing: 0.04em; text-transform: uppercase; color: ${pal.inkSecondary}; background: ${pal.colorScheme === 'dark' ? 'rgba(255,255,255,0.05)' : '#F5F3EE'}; }
  .bb-table-wrap td:first-child { font-weight: 700; }
  em { font-style: italic; }
  .page-marker { display: flex; align-items: center; gap: 10px; margin: 6px 0 16px; }
  .page-marker span { flex: 1; height: 1px; background: ${pal.divider}; }
  .page-marker strong { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: ${pal.muted}; font-size: 10.5px; letter-spacing: 1.5px; }
  .bb-highlight { background: ${pal.hlFill}; color: inherit; border-radius: 3px; padding: 0 1px; ${pal.colorScheme === 'dark' ? `box-shadow: inset 0 -2px 0 rgba(${HL_ORANGE},0.90);` : ''} }
  /* Tapping a highlight opens the Delete/Note/Copy bar; this is the matching
     selected state, so it is obvious which passage the bar acts on. Neal,
     2026-12-09: an underline, not a box or a change of fill — the highlight
     stays itself and the rule marks it. The rule is a deeper shade of the
     highlight, never ink: black would read as part of the type. Applied to
     every span of a passage that spans paragraphs. */
  .bb-highlight.bb-hl-active { box-shadow: inset 0 -2px 0 ${pal.colorScheme === 'dark' ? `rgba(${HL_ORANGE},1)` : 'rgba(214,158,0,0.95)'}; }
  .bb-hl-pulse { animation: bbpulse 1.5s ease-out; border-radius: 3px; }
  @keyframes bbpulse { 0%, 22% { box-shadow: 0 0 0 3px ${pal.colorScheme === 'dark' ? `rgba(${HL_ORANGE},0.65)` : 'rgba(214,158,0,0.55)'}; } 100% { box-shadow: 0 0 0 0 ${pal.colorScheme === 'dark' ? `rgba(${HL_ORANGE},0)` : 'rgba(214,158,0,0)'}; } }
  .search-hit { background: ${pal.searchHit}; color: inherit; border-radius: 3px; }
  .bb-paragraph { cursor: text; }
  .selection-toolbar { position: fixed; left: 16px; top: 16px; z-index: 9999; display: none; gap: 2px; align-items: stretch; padding: 6px; border-radius: 16px; background: ${pal.toolbarBg}; box-shadow: 0 12px 30px rgba(0,0,0,0.20); border: 1px solid ${pal.toolbarBorder}; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .selection-toolbar.visible { display: flex; }
  .selection-toolbar button { appearance: none; -webkit-appearance: none; border: 0; background: transparent; display: flex; flex-direction: column; align-items: center; justify-content: flex-start; gap: 5px; min-width: 60px; padding: 9px 8px 7px; color: ${pal.ink}; font-size: 11px; line-height: 12px; font-weight: 600; border-radius: 11px; }
  .selection-toolbar button:active { background: ${pal.colorScheme === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)'}; }
  .selection-toolbar .ic { width: 24px; height: 24px; display: flex; align-items: center; justify-content: center; }
  .selection-toolbar .ic svg { width: 21px; height: 21px; display: block; }
  .selection-toolbar .ic, .selection-toolbar .ic * { pointer-events: none; }
  .selection-toolbar .hl-swatch { width: 20px; height: 20px; border-radius: 50%; background: ${pal.colorScheme === 'dark' ? `rgba(${HL_ORANGE},0.55)` : HL_FILL}; border: 1.5px solid ${pal.colorScheme === 'dark' ? '#FB923C' : '#E6C766'}; box-sizing: border-box; }
</style>
</head>
<body>
  <div id="selection-toolbar" class="selection-toolbar" aria-hidden="true">
    <button data-action="highlight" type="button"><span class="ic"><span class="hl-swatch"></span></span>Highlight</button>
    <button data-action="copy" type="button"><span class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg></span>Copy</button>
    <button data-action="share" type="button"><span class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V3"/><path d="M8.5 6.5L12 3l3.5 3.5"/><path d="M5 12v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg></span>Share</button>
  </div>
  <!-- Tapping an existing highlight opens this bar (Kindle-style) instead of a
       modal: Delete and Copy act at once, Note opens the entry box. -->
  <div id="highlight-toolbar" class="selection-toolbar" aria-hidden="true">
    <button data-hl-action="delete" type="button"><span class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/><path d="M9 7V4h6v3"/></svg></span>Delete</button>
    <button data-hl-action="note" type="button"><span class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h9l5 5v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z"/><path d="M14 4v5h5"/><path d="M8 13h8"/><path d="M8 17h5"/></svg></span>Note</button>
    <button data-hl-action="copy" type="button"><span class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg></span>Copy</button>
  </div>
  ${body}
<script>
  window.__savedHighlights = ${JSON.stringify(rangeHighlights)};
  window.__searchTerm = ${JSON.stringify(params.searchTerm || '')};
  window.__pendingSelection = null;

  // Resize the live document without reloading the WebView. Anchor the first
  // visible paragraph at the same viewport offset while the text reflows, so
  // changing Aa keeps the reader on the same words instead of jumping home.
  window.__setReaderTypography = function(fontSize, lineHeight) {
    var paragraphs = Array.from(document.querySelectorAll('.bb-paragraph, .bb-table-wrap'));
    var anchor = paragraphs.find(function(paragraph) {
      return paragraph.getBoundingClientRect().bottom > 0;
    }) || paragraphs[0];
    var oldTop = anchor ? anchor.getBoundingClientRect().top : 0;
    paragraphs.forEach(function(paragraph) {
      paragraph.style.fontSize = fontSize + 'px';
      paragraph.style.lineHeight = lineHeight + 'px';
    });
    if (anchor) {
      var newTop = anchor.getBoundingClientRect().top;
      window.scrollBy(0, newTop - oldTop);
    }
    currentPage();
  };

  function post(payload) {
    window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(payload));
  }

  function textNodesWithin(element) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let node;
    while ((node = walker.nextNode())) nodes.push(node);
    return nodes;
  }

  function rangeForOffsets(element, start, end) {
    const nodes = textNodesWithin(element);
    let current = 0;
    let startNode = null;
    let endNode = null;
    let startNodeOffset = 0;
    let endNodeOffset = 0;

    for (const node of nodes) {
      const next = current + node.textContent.length;
      if (!startNode && start >= current && start <= next) {
        startNode = node;
        startNodeOffset = start - current;
      }
      if (!endNode && end >= current && end <= next) {
        endNode = node;
        endNodeOffset = end - current;
        break;
      }
      current = next;
    }

    if (!startNode || !endNode) return null;
    const range = document.createRange();
    range.setStart(startNode, startNodeOffset);
    range.setEnd(endNode, endNodeOffset);
    return range;
  }

  function applyHighlight(highlight) {
    const paragraph = document.querySelector('[data-pid="' + highlight.paragraphId + '"]');
    if (!paragraph || highlight.startOffset == null || highlight.endOffset == null) return;
    const range = rangeForOffsets(paragraph, highlight.startOffset, highlight.endOffset);
    if (!range || range.collapsed) return;
    const span = document.createElement('span');
    span.className = 'bb-highlight';
    span.dataset.highlightId = highlight.id;
    if (highlight.groupId) span.dataset.groupId = highlight.groupId;
    try {
      const contents = range.extractContents();
      span.appendChild(contents);
      range.insertNode(span);
    } catch (_err) {
      // Ignore malformed or overlapping ranges; the saved snapshot still exists in the list.
    }
  }

  function applySearch(term) {
    if (!term) return;
    const safe = term.replace(/[.*+?^${'{}'}()|[\\]\\\\]/g, '\\\\$&');
    const regex = new RegExp('\\\\b' + safe, 'gi');
    document.querySelectorAll('.bb-paragraph').forEach((paragraph) => {
      textNodesWithin(paragraph).forEach((node) => {
        if (!regex.test(node.textContent)) return;
        regex.lastIndex = 0;
        const frag = document.createDocumentFragment();
        let last = 0;
        let match;
        while ((match = regex.exec(node.textContent))) {
          if (match.index > last) frag.appendChild(document.createTextNode(node.textContent.slice(last, match.index)));
          let end = match.index + match[0].length;
          while (end < node.textContent.length && /[a-zA-Z]/.test(node.textContent[end])) end++;
          const mark = document.createElement('span');
          mark.className = 'search-hit';
          mark.textContent = node.textContent.slice(match.index, end);
          frag.appendChild(mark);
          last = end;
          regex.lastIndex = end;
        }
        if (last < node.textContent.length) frag.appendChild(document.createTextNode(node.textContent.slice(last)));
        node.parentNode.replaceChild(frag, node);
      });
    });
  }

  function currentPage() {
    const paragraphs = Array.from(document.querySelectorAll('.bb-paragraph'));
    let active = paragraphs[0];
    for (const paragraph of paragraphs) {
      if (paragraph.getBoundingClientRect().top <= window.innerHeight / 3) active = paragraph;
      else break;
    }
    // The reading spot, as a paragraph + how far into it we are — the host
    // hands this to the next reader (expand / fold) so the words under the
    // viewport top stay there. Null at the very top, so a handoff from an
    // unscrolled chapter opens at the chapter head (label and all) instead of
    // under it.
    var anchorPid = null;
    var anchorOffset = 0;
    if ((window.scrollY || window.pageYOffset || 0) > 2) {
      for (const paragraph of paragraphs) {
        const rect = paragraph.getBoundingClientRect();
        if (rect.bottom > 0) {
          anchorPid = paragraph.dataset.pid || null;
          anchorOffset = rect.height > 0 ? Math.max(0, Math.min(1, -rect.top / rect.height)) : 0;
          break;
        }
      }
    }
    if (active) post({ type: 'page', pageNumber: Number(active.dataset.page), pid: anchorPid, offset: anchorOffset });
  }

  // Put a saved reading spot back: paragraph pid at the viewport top with
  // frac of its own height already scrolled past. Height-relative, so the
  // spot survives the reflow between the pane and the full screen.
  window.__scrollToAnchor = function(pid, frac) {
    if (!pid) return false;
    var el = document.querySelector('[data-pid="' + pid + '"]');
    if (!el) return false;
    el.scrollIntoView({ block: 'start' });
    if (frac) window.scrollBy(0, Math.round(frac * el.getBoundingClientRect().height));
    currentPage();
    return true;
  };

  const USE_NATIVE_MENU = ${params.nativeSelectionMenu ? 'true' : 'false'};

  function hideSelectionToolbar(clearSelection) {
    const toolbar = document.getElementById('selection-toolbar');
    toolbar.classList.remove('visible');
    toolbar.setAttribute('aria-hidden', 'true');
    window.__pendingSelection = null;
    if (clearSelection) {
      const selection = window.getSelection();
      selection && selection.removeAllRanges();
    }
  }

  // Float a toolbar over a rect: above it when there is room, below otherwise,
  // clamped to the viewport. Shared by the selection bar and the highlight bar.
  function positionToolbar(toolbar, rect) {
    toolbar.classList.add('visible');
    toolbar.setAttribute('aria-hidden', 'false');
    const width = toolbar.offsetWidth || 230;
    const height = toolbar.offsetHeight || 42;
    const left = Math.max(10, Math.min(window.innerWidth - width - 10, rect.left + (rect.width / 2) - (width / 2)));
    const above = rect.top - height - 10;
    const top = above > 10 ? above : Math.min(window.innerHeight - height - 10, rect.bottom + 10);
    toolbar.style.left = left + 'px';
    toolbar.style.top = top + 'px';
  }

  function positionSelectionToolbar(range) {
    positionToolbar(document.getElementById('selection-toolbar'), range.getBoundingClientRect());
  }

  // Mark the tapped passage as selected. A passage spanning paragraphs is
  // stored as one highlight per paragraph tied by groupId, and the bar acts on
  // the whole group, so light up every span of it.
  function markActiveHighlight(span) {
    const previous = document.querySelectorAll('.bb-highlight.bb-hl-active');
    for (let i = 0; i < previous.length; i += 1) previous[i].classList.remove('bb-hl-active');
    if (!span) return;
    const selector = span.dataset.groupId
      ? '.bb-highlight[data-group-id="' + span.dataset.groupId + '"]'
      : '.bb-highlight[data-highlight-id="' + span.dataset.highlightId + '"]';
    const spans = document.querySelectorAll(selector);
    for (let i = 0; i < spans.length; i += 1) spans[i].classList.add('bb-hl-active');
  }

  function hideHighlightToolbar() {
    const toolbar = document.getElementById('highlight-toolbar');
    toolbar.classList.remove('visible');
    toolbar.setAttribute('aria-hidden', 'true');
    window.__activeHighlightId = null;
    markActiveHighlight(null);
  }
  // Native closes the bar after Note, whose modal covers the page anyway.
  window.__hideHighlightToolbar = hideHighlightToolbar;

  function computeSelection() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return null;
    }
    const range = selection.getRangeAt(0);
    const paragraphs = Array.from(document.querySelectorAll('.bb-paragraph'));
    // A selection edge can land outside a paragraph (page markers, the chapter
    // label, whitespace between blocks) while the user drags a handle. Never
    // cancel the selection for that — clamp to the paragraphs the range
    // actually touches so the drag keeps going.
    let startParagraph = range.startContainer.parentElement && range.startContainer.parentElement.closest('.bb-paragraph');
    let endParagraph = range.endContainer.parentElement && range.endContainer.parentElement.closest('.bb-paragraph');
    if (!startParagraph || !endParagraph) {
      const touched = paragraphs.filter((paragraph) => range.intersectsNode(paragraph));
      if (touched.length === 0) {
        hideSelectionToolbar(false);
        return;
      }
      if (!startParagraph) startParagraph = touched[0];
      if (!endParagraph) endParagraph = touched[touched.length - 1];
    }

    const startIndex = paragraphs.indexOf(startParagraph);
    const endIndex = paragraphs.indexOf(endParagraph);
    if (startIndex < 0 || endIndex < 0 || endIndex < startIndex) {
      return null;
    }

    function offsetInParagraph(paragraph, node, offset) {
      if (!paragraph.contains(node)) {
        // Edge sits outside the clamped paragraph: snap to its start or end.
        const position = paragraph.compareDocumentPosition(node);
        return (position & Node.DOCUMENT_POSITION_PRECEDING) ? 0 : paragraph.textContent.length;
      }
      const pre = document.createRange();
      pre.selectNodeContents(paragraph);
      pre.setEnd(node, offset);
      return pre.toString().length;
    }

    const startOffset = offsetInParagraph(startParagraph, range.startContainer, range.startOffset);
    const endOffset = offsetInParagraph(endParagraph, range.endContainer, range.endOffset);
    const text = selection.toString().trim();
    const ranges = [];

    if (startParagraph === endParagraph) {
      ranges.push({
        paragraphId: startParagraph.dataset.pid,
        startOffset,
        endOffset
      });
    } else {
      for (let index = startIndex; index <= endIndex; index++) {
        const paragraph = paragraphs[index];
        const paragraphTextLength = paragraph.textContent.length;
        const segmentStart = index === startIndex ? startOffset : 0;
        const segmentEnd = index === endIndex ? endOffset : paragraphTextLength;
        if (segmentEnd > segmentStart) {
          ranges.push({
            paragraphId: paragraph.dataset.pid,
            startOffset: segmentStart,
            endOffset: segmentEnd
          });
        }
      }
    }

    if (!text || ranges.length === 0) {
      return null;
    }
    return { text, ranges, range };
  }

  // The in-page toolbar path (Android).
  function readSelection() {
    const found = computeSelection();
    if (!found) {
      hideSelectionToolbar(false);
      return;
    }
    window.__pendingSelection = { text: found.text, ranges: found.ranges };
    if (USE_NATIVE_MENU) return;
    positionSelectionToolbar(found.range);
  }

  // Called from native when one of our items is picked out of the system edit
  // menu. It reads the selection fresh rather than trusting __pendingSelection,
  // which is only written once a selection has gone quiet -- the user can tap
  // Highlight before that.
  window.__nativeMenuAction = function(action) {
    // __pendingSelection is the fallback in case iOS has already dropped the
    // selection by the time this runs.
    const found = computeSelection() || window.__pendingSelection;
    if (!found || !found.ranges || found.ranges.length === 0) return;
    post({ type: 'selectionAction', action: action, text: found.text, ranges: found.ranges });
    const selection = window.getSelection();
    selection && selection.removeAllRanges();
    window.__pendingSelection = null;
  };

  document.addEventListener('click', (event) => {
    if (event.target.closest && event.target.closest('#highlight-toolbar')) return;
    const target = event.target.closest && event.target.closest('.bb-highlight');
    if (target && target.dataset.highlightId) {
      window.__activeHighlightId = target.dataset.highlightId;
      markActiveHighlight(target);
      positionToolbar(document.getElementById('highlight-toolbar'), target.getBoundingClientRect());
      return;
    }
    hideHighlightToolbar();
  });
  // Scrolling leaves the bar stranded over the wrong words, so drop it.
  window.addEventListener('scroll', () => { if (window.__activeHighlightId) hideHighlightToolbar(); }, { passive: true });

  function runHighlightAction(event) {
    event.preventDefault();
    const button = event.target.closest && event.target.closest('button[data-hl-action]');
    if (!button || !window.__activeHighlightId) return;
    if (window.__hlActionInFlight) return;
    window.__hlActionInFlight = true;
    post({ type: 'highlightAction', action: button.dataset.hlAction, highlightId: window.__activeHighlightId });
    // Note keeps the bar up behind its modal until native says otherwise; the
    // other two finish here.
    if (button.dataset.hlAction !== 'note') hideHighlightToolbar();
    setTimeout(() => { window.__hlActionInFlight = false; }, 300);
  }

  const highlightToolbar = document.getElementById('highlight-toolbar');
  highlightToolbar.addEventListener('touchstart', (event) => event.preventDefault());
  highlightToolbar.addEventListener('mousedown', (event) => event.preventDefault());
  highlightToolbar.addEventListener('touchend', runHighlightAction);
  highlightToolbar.addEventListener('click', runHighlightAction);
  function runSelectionAction(event) {
    event.preventDefault();
    const button = event.target.closest && event.target.closest('button[data-action]');
    if (!button || !window.__pendingSelection) return;
    if (window.__toolbarActionInFlight) return;
    window.__toolbarActionInFlight = true;
    post({ type: 'selectionAction', action: button.dataset.action, text: window.__pendingSelection.text, ranges: window.__pendingSelection.ranges });
    hideSelectionToolbar(true);
    setTimeout(() => { window.__toolbarActionInFlight = false; }, 300);
  }

  const toolbar = document.getElementById('selection-toolbar');
  toolbar.addEventListener('touchstart', (event) => event.preventDefault());
  toolbar.addEventListener('mousedown', (event) => event.preventDefault());
  toolbar.addEventListener('touchend', runSelectionAction);
  toolbar.addEventListener('click', runSelectionAction);

  // Finger on → toolbar hidden; finger off with text selected → toolbar shown.
  // While a drag is live, selectionchange fires continuously and keeps hiding
  // it; the toolbar appears once the selection goes quiet. The __touchDown
  // latch keeps it hidden during a motionless long-press — but iOS swallows
  // the touchend when a native handle drag takes over, so the latch can stick
  // "down" forever. Two defenses: pointerup/pointercancel as extra release
  // signals, and a bounded defer — after ~1s of a perfectly still selection
  // the latch is presumed stale and the toolbar shows anyway.
  window.__touchDown = false;
  window.__deferCount = 0;
  function scheduleToolbar(delay) {
    clearTimeout(window.__selectionTimer);
    window.__selectionTimer = setTimeout(() => {
      if (window.__touchDown && window.__deferCount < 2) {
        window.__deferCount++;
        scheduleToolbar(200);
        return;
      }
      window.__touchDown = false;
      window.__deferCount = 0;
      readSelection();
    }, delay);
  }
  function touchRelease() { window.__touchDown = false; window.__deferCount = 0; scheduleToolbar(180); }
  document.addEventListener('touchstart', () => { window.__touchDown = true; window.__deferCount = 0; }, true);
  document.addEventListener('touchcancel', touchRelease, true);
  document.addEventListener('pointerup', touchRelease, true);
  document.addEventListener('pointercancel', touchRelease, true);
  document.addEventListener('selectionchange', () => {
    hideSelectionToolbar(false);
    scheduleToolbar(600);
  });
  document.addEventListener('touchend', touchRelease, true);
  document.addEventListener('mouseup', () => { scheduleToolbar(120); });
  // Scrolling must not kill an in-progress selection (dragging a handle near
  // the screen edge scrolls the page). Hide the toolbar while moving, keep the
  // selection, and reposition the toolbar once the scroll settles.
  window.addEventListener('scroll', () => {
    hideSelectionToolbar(false);
    clearTimeout(window.__pageTimer); window.__pageTimer = setTimeout(currentPage, 100);
    scheduleToolbar(600);
  });
  window.__addSavedHighlight = function(highlight) { applyHighlight(highlight); };
  // Deleting unwraps the span in place — reloading the document instead would
  // throw away the reader's scroll position.
  window.__removeSavedHighlight = function(ids) {
    var list = [].concat(ids);
    var touched = [];
    list.forEach(function(id) {
      var spans = document.querySelectorAll('.bb-highlight[data-highlight-id="' + id + '"]');
      for (var i = 0; i < spans.length; i++) {
        var span = spans[i];
        var parent = span.parentNode;
        if (!parent) continue;
        while (span.firstChild) parent.insertBefore(span.firstChild, span);
        parent.removeChild(span);
        if (touched.indexOf(parent) === -1) touched.push(parent);
      }
    });
    // Re-merge the text nodes the unwrap split, so the offsets used to place
    // the remaining highlights keep lining up.
    touched.forEach(function(node) { if (node.normalize) node.normalize(); });
  };

  applySearch(window.__searchTerm);
  window.__savedHighlights.forEach(applyHighlight);
  // Resuming: land on the spot before the first paint, then again once layout
  // settles below (the same call twice is idempotent), so handing a chapter
  // between the pane and the full screen never flashes the chapter head.
  ${resumeJs}
  setTimeout(() => {
    ${params.resumeParagraphId
      ? resumeJs
      : params.scrollToParagraphId
      ? `var __p = document.querySelector('[data-pid="${escapeHtml(params.scrollToParagraphId)}"]'); if (__p) { __p.scrollIntoView({ block: 'center' }); var __hls = __p.querySelectorAll('.bb-highlight, .search-hit'); for (var __i=0;__i<__hls.length;__i++) __hls[__i].classList.add('bb-hl-pulse'); setTimeout(function(){ for (var __j=0;__j<__hls.length;__j++) __hls[__j].classList.remove('bb-hl-pulse'); }, 1500); } else { var __h = document.querySelector('.search-hit'); if (__h) __h.scrollIntoView({ block: 'center' }); }`
      : params.searchTerm
      ? `var __h = document.querySelector('.search-hit'); if (__h) { __h.scrollIntoView({ block: 'center' }); } else { var __pg = document.querySelector('[data-page="${params.scrollToPage ?? 0}"]'); if (__pg) __pg.scrollIntoView(); }`
      : params.scrollToPage
      ? `const target = document.querySelector('[data-page="${params.scrollToPage}"]'); if (target) target.scrollIntoView();`
      : ''}
    currentPage();
  }, 60);
</script>
</body>
</html>`;
}

export function BigBookHtmlReader({ visible, initialChapterId, scrollToPage, scrollToParagraphId, searchTerm, onClose, embedded, onChapterChange, onExpand, resumeAnchor, onAnchorChange }: BigBookHtmlReaderProps) {
  useReadingTime('Big Book', { format: 'text' });
  const styles = useThemedStyles(makeStyles);
  const { c, colors, isDark, mode } = useTokens();
  const ACCENT = colors.steel;
  const ACCENT_INK = colors.steelDark;
  const pal = READER_PALETTES[mode];
  const webViewRef = useRef<WebView>(null);
  const insets = useSafeAreaInsets();
  const { currentChapter, currentChapterId, loadChapter, goToNextChapter, goToPreviousChapter } = useBigBookContent();
  // Reading text = the shared "Aa" size, layered on the OS text-size. The WebView
  // ignores Dynamic Type (CSS has -webkit-text-size-adjust:none), so unlike the
  // native readers it wouldn't grow with the system text-size — we apply the OS
  // font scale to the HTML px ourselves so the Big Book matches Daily Reflection
  // et al. at the same "Aa" step.
  const { readingSize: fontSize, readingLineHeight: lineHeight } = useReadingSize();
  const fontScale = PixelRatio.getFontScale();
  const scaledFontSize = Math.round(fontSize * fontScale);
  const scaledLineHeight = Math.round(lineHeight * fontScale);
  const { addBookmark, deleteBookmark, isPageBookmarked, getBookmarkForPage } = useBigBookBookmarks();
  const { highlights, addRangeHighlight, updateHighlight, updateHighlightNote, deleteHighlight } = useBigBookHighlights();
  const [currentPageNumber, setCurrentPageNumber] = useState<number | null>(null);
  const [editingHighlight, setEditingHighlight] = useState<BigBookHighlight | null>(null);
  const [showHighlightEditMenu, setShowHighlightEditMenu] = useState(false);
  const [showDisplaySheet, setShowDisplaySheet] = useState(false);
  const [showHint, setShowHint] = useState(false);

  // First-use hint: teach the press-and-hold gesture once, then never again.
  useEffect(() => {
    AsyncStorage.getItem(HINT_SEEN_KEY)
      .then((v) => { if (v !== '1') setShowHint(true); })
      .catch(() => {});
  }, []);
  const dismissHint = useCallback(() => {
    setShowHint(false);
    AsyncStorage.setItem(HINT_SEEN_KEY, '1').catch(() => {});
  }, []);

  const meta = currentChapterId ? getChapterMeta(currentChapterId) : undefined;
  const useRoman = meta?.useRomanNumerals || false;
  const chapterNumber = meta?.chapterNumber;

  // Where this reader is reading. Seeded by the host's hand-off so the
  // document is BUILT at that spot, then kept current by the WebView's scroll
  // reports — a rebuild (Aa, theme, highlight edit) lands on the same words.
  // A ref, not state: the scroll reports must not re-render the reader.
  const anchorRef = useRef<ReaderAnchor | null>(resumeAnchor ?? null);
  const adoptedAnchorRef = useRef<ReaderAnchor | null>(resumeAnchor ?? null);

  useEffect(() => { loadChapter(initialChapterId); }, [initialChapterId, loadChapter]);

  // The host handing back a newer spot than the one we mounted with: the
  // full-screen reader closed and this pane has to catch up. Scroll the live
  // document rather than rebuilding it, so nothing flashes.
  useEffect(() => {
    if (resumeAnchor === adoptedAnchorRef.current) return;
    adoptedAnchorRef.current = resumeAnchor ?? null;
    anchorRef.current = resumeAnchor ?? null;
    if (!resumeAnchor || resumeAnchor.chapterId !== currentChapterId) return;
    webViewRef.current?.injectJavaScript(
      `window.__scrollToAnchor && window.__scrollToAnchor(${JSON.stringify(resumeAnchor.paragraphId)}, ${resumeAnchor.offset}); true;`
    );
  }, [resumeAnchor, currentChapterId]);

  // Let the host track which chapter is actually showing (Prev/Next moves it
  // without touching initialChapterId).
  useEffect(() => {
    if (currentChapterId) onChapterChange?.(currentChapterId);
  }, [currentChapterId, onChapterChange]);

  useEffect(() => {
    // Embedded panes must not swallow Android back presses — the reader is
    // part of the screen there, not an overlay to dismiss.
    if (!visible || embedded) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { onClose(); return true; });
    return () => sub.remove();
  }, [visible, embedded, onClose]);

  useEffect(() => {
    if (currentChapter) setCurrentPageNumber(currentChapter.pageRange[0]);
  }, [currentChapter]);

  const currentHighlights = useMemo(() => {
    if (!currentChapterId) return [];
    return highlights.filter((highlight) => highlight.chapterId === currentChapterId);
  }, [currentChapterId, highlights]);

  const displayTitle = (currentChapter?.title ?? '').replace(/^\d+\.\s*/, '');
  const html = useMemo(() => {
    if (!currentChapter) return `<html><body style="background:${pal.paper}"></body></html>`;
    // Read (never subscribe to) the live anchor: a dependency on it would
    // rebuild the document on every scroll tick. This is the one place the
    // spot is needed — when a new document is built, for whatever reason.
    const resume = anchorRef.current;
    const resumeHere = resume && resume.chapterId === currentChapterId ? resume : null;
    return buildHtml({
      paragraphs: currentChapter.paragraphs,
      highlights: currentHighlights,
      fontSize: scaledFontSize,
      lineHeight: scaledLineHeight,
      useRoman,
      scrollToPage,
      scrollToParagraphId,
      searchTerm,
      resumeParagraphId: resumeHere?.paragraphId,
      resumeOffset: resumeHere?.offset,
      nativeSelectionMenu: USE_NATIVE_SELECTION_MENU,
      pal,
    });
  // Typography changes are injected into the live document below. Keeping
  // them out of this dependency list prevents a source reload/scroll reset.
  }, [currentChapter, currentChapterId, useRoman, scrollToPage, scrollToParagraphId, searchTerm, pal]);

  const webSource = useMemo(() => ({ html }), [html]);

  useEffect(() => {
    webViewRef.current?.injectJavaScript(
      `window.__setReaderTypography && window.__setReaderTypography(${scaledFontSize}, ${scaledLineHeight}); true;`
    );
  }, [scaledFontSize, scaledLineHeight]);

  const handleBookmarkPress = async () => {
    if (!currentPageNumber || !currentChapterId) return;
    try {
      const existing = getBookmarkForPage(currentPageNumber);
      if (existing) {
        await deleteBookmark(existing.id);
      } else {
        await addBookmark(currentPageNumber, currentChapterId, '');
        logEvent('bookmark_added', { book: 'Big Book', page: currentPageNumber });
      }
    } catch (error) {
      console.error('[BigBookHtmlReader] bookmark toggle', error);
    }
  };

  const createRangeHighlights = useCallback(async (
    ranges: Array<{ paragraphId: string; startOffset: number; endOffset: number }>,
    text: string
  ) => {
    if (!currentChapterId || ranges.length === 0) return [];
    logEvent('highlight_created', { book: 'Big Book', chapter: currentChapterId });
    const groupId = `highlight_group_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const created = await Promise.all(ranges.map((item) =>
      addRangeHighlight(
        item.paragraphId,
        currentChapterId,
        item.startOffset,
        item.endOffset,
        HIGHLIGHT_COLOR,
        text,
        groupId
      )
    ));
    created.forEach((highlight) => {
      webViewRef.current?.injectJavaScript(`window.__addSavedHighlight && window.__addSavedHighlight(${JSON.stringify({
        id: highlight.id,
        groupId: highlight.groupId,
        paragraphId: highlight.paragraphId,
        startOffset: highlight.startOffset,
        endOffset: highlight.endOffset,
        color: highlight.color,
      })}); true;`);
    });
    return created;
  }, [addRangeHighlight, currentChapterId]);

  // iOS only: Apple's selection menu fired one of our items. The key matches
  // the in-page toolbar's data-action values, so both paths land on the same
  // 'selectionAction' message.
  const handleNativeMenuSelection = useCallback((event: { nativeEvent: { key: string } }) => {
    const action = event.nativeEvent?.key;
    if (!action) return;
    webViewRef.current?.injectJavaScript(
      `window.__nativeMenuAction && window.__nativeMenuAction(${JSON.stringify(action)}); true;`
    );
  }, []);

  // Unwrap the spans in the live document rather than rebuilding the HTML — a
  // rebuild remounts the WebView and drops the reader back to the top of the
  // chapter. Mirrors how creation injects the new highlight.
  const removeHighlightGroup = useCallback(async (ids: string[]) => {
    await Promise.all(ids.map((id) => deleteHighlight(id)));
    webViewRef.current?.injectJavaScript(
      `window.__removeSavedHighlight && window.__removeSavedHighlight(${JSON.stringify(ids)}); true;`
    );
  }, [deleteHighlight]);

  const handleWebMessage = useCallback(async (event: WebViewMessageEvent) => {
    let message: WebMessage;
    try {
      message = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }

    if (message.type === 'page') {
      if (Number.isFinite(message.pageNumber)) setCurrentPageNumber(message.pageNumber);
      // Keep the reading spot current, and hand it up so a presentation
      // change (expand, collapse, fold) can resume here.
      const next: ReaderAnchor | null = message.pid && currentChapterId
        ? { chapterId: currentChapterId, paragraphId: message.pid, offset: message.offset ?? 0 }
        : null;
      anchorRef.current = next;
      adoptedAnchorRef.current = next;
      onAnchorChange?.(next);
      return;
    }

    if (message.type === 'unsupportedSelection') {
      Alert.alert('Selection too large', message.reason);
      return;
    }

    // Kindle-style: tapping a highlight opens an in-page Delete / Note / Copy
    // bar. Delete and Copy act straight away; only Note opens a modal.
    if (message.type === 'highlightAction') {
      const highlight = highlights.find((item) => item.id === message.highlightId);
      if (!highlight) return;
      // A passage spanning paragraphs is stored as one highlight per paragraph,
      // tied by groupId; every action works on the whole group.
      const group = highlight.groupId
        ? highlights.filter((item) => item.groupId === highlight.groupId)
        : [highlight];
      try {
        if (message.action === 'note') {
          setEditingHighlight(highlight);
          setShowHighlightEditMenu(true);
          return;
        }
        if (message.action === 'copy') {
          await Clipboard.setStringAsync(group.map((item) => item.textSnapshot).join(' ').trim());
          return;
        }
        if (message.action === 'delete') {
          await removeHighlightGroup(group.map((item) => item.id));
        }
      } catch (error) {
        console.error('[BigBookHtmlReader] highlight action', error);
        Alert.alert('Highlight action failed', 'Please try again.');
      }
      return;
    }

    if (message.type === 'selectionAction') {
      try {
        if (message.action === 'highlight') {
          // Just record and render it (Neal, 2026-07-22) — no note editor on
          // creation. Tapping the highlighted text opens the note/delete menu.
          await createRangeHighlights(message.ranges, message.text);
          return;
        }
        if (message.action === 'copy') {
          await Clipboard.setStringAsync(message.text);
          return;
        }
        if (message.action === 'share') {
          await Share.share({ message: message.text });
        }
      } catch (error) {
        console.error('[BigBookHtmlReader] selection action', error);
        Alert.alert('Selection action failed', 'Please try again.');
      }
      return;
    }

    if (message.type === 'selection') {
      if (!currentChapterId) return;
      try {
        await createRangeHighlights([{
          paragraphId: message.paragraphId,
          startOffset: message.startOffset,
          endOffset: message.endOffset,
        }], message.text);
      } catch (error) {
        console.error('[BigBookHtmlReader] create range highlight', error);
      }
    }

    if (message.type === 'selectionRanges') {
      if (!currentChapterId) return;
      try {
        await createRangeHighlights(message.ranges, message.text);
      } catch (error) {
        console.error('[BigBookHtmlReader] create grouped range highlight', error);
      }
    }
  }, [createRangeHighlights, currentChapterId, highlights, onAnchorChange, removeHighlightGroup]);

  // The in-page bar stays up behind the note modal; closing the modal is what
  // takes it down.
  const closeNoteEditor = useCallback(() => {
    setShowHighlightEditMenu(false);
    setEditingHighlight(null);
    webViewRef.current?.injectJavaScript('window.__hideHighlightToolbar && window.__hideHighlightToolbar(); true;');
  }, []);

  const handleUpdateHighlightNote = async (note: string) => {
    if (!editingHighlight) return;
    try {
      if (editingHighlight.groupId) {
        const group = highlights.filter((item) => item.groupId === editingHighlight.groupId);
        await Promise.all(group.map((item) => updateHighlight(item.id, { note })));
      } else {
        await updateHighlightNote(editingHighlight.id, note);
      }
      closeNoteEditor();
    } catch (error) {
      console.error('[BigBookHtmlReader] update note', error);
    }
  };

  const isCurrentPageBookmarked = currentPageNumber ? isPageBookmarked(currentPageNumber) : false;

  // Embedded: inside the app tree, where the root SideInsetGuard already pads
  // the sides. Modal: its own native window, so it must respect the left/right
  // insets (the Duo's 84pt camera strip) itself.
  const body = (
        <SafeAreaView style={styles.screen} edges={embedded ? ['top'] : ['top', 'bottom', 'left', 'right']}>
          <View style={styles.header}>
            {!embedded && (
              <Pressable onPress={onClose} hitSlop={8} style={styles.backBtn} accessibilityRole="button" accessibilityLabel="Close">
                <ChevronLeft size={22} color={c.text} strokeWidth={2} />
              </Pressable>
            )}
            <View style={styles.flex}>
              <Text style={[styles.title, embedded && styles.titleEmbedded]} numberOfLines={1}>{displayTitle || 'Loading...'}</Text>
            </View>
          </View>

          <View style={styles.actionRow}>
            <Text style={styles.pageLabel}>{currentPageNumber ? `Page ${formatPageNumber(currentPageNumber, useRoman)}` : ' '}</Text>
            <View style={styles.actions}>
              <Pressable
                onPress={() => setShowDisplaySheet(true)}
                style={[styles.textSizeBtn, { borderColor: c.border }]}
                accessibilityRole="button"
                accessibilityLabel="Text size"
              >
                <Text style={styles.textSizeLabel}>aA</Text>
              </Pressable>
              <Pressable onPress={handleBookmarkPress} hitSlop={6} style={[styles.bmBtn, { borderColor: isCurrentPageBookmarked ? ACCENT : c.border }]} accessibilityRole="button" accessibilityLabel={isCurrentPageBookmarked ? 'Remove bookmark' : 'Bookmark this page'} accessibilityState={{ selected: isCurrentPageBookmarked }}>
                <BookmarkIcon size={16} color={isCurrentPageBookmarked ? ACCENT_INK : c.textSecondary} fill={isCurrentPageBookmarked ? ACCENT : 'transparent'} strokeWidth={2} />
              </Pressable>
              {embedded && onExpand ? (
                <Pressable onPress={onExpand} hitSlop={6} style={[styles.bmBtn, { borderColor: c.border }]} accessibilityRole="button" accessibilityLabel="Expand to full screen">
                  <Maximize2 size={15} color={c.textSecondary} strokeWidth={2} />
                </Pressable>
              ) : null}
            </View>
          </View>

          <WebView
            key={`bb-html-${currentChapterId}`}
            ref={webViewRef}
            originWhitelist={['*']}
            source={webSource}
            style={styles.webView}
            // Pin Android WebView zoom to 100% so the system font scale isn't
            // applied twice (we already fold it into the HTML px above).
            textZoom={100}
            scrollEnabled
            showsVerticalScrollIndicator={false}
            onMessage={handleWebMessage}
            javaScriptEnabled
            allowsLinkPreview={false}
            // iOS: our Highlight rides inside Apple's selection menu (patched
            // react-native-webview, patches/react-native-webview+14.0.1.patch).
            // Android: an empty list clears the system selection bar, leaving
            // the in-page toolbar on its own.
            menuItems={USE_NATIVE_SELECTION_MENU ? NATIVE_MENU_ITEMS : NO_MENU_ITEMS}
            onCustomMenuSelection={handleNativeMenuSelection}
          />

          {showHint && (
            <View style={styles.hintBar}>
              <Text style={styles.hintText}>Press and hold any passage to highlight, copy, or share it.</Text>
              <Pressable onPress={dismissHint} hitSlop={8} style={styles.hintClose} accessibilityRole="button">
                <Text style={styles.hintCloseText}>Got it</Text>
              </Pressable>
            </View>
          )}

          <View style={styles.footer}>
            <Pressable onPress={goToPreviousChapter} style={styles.navBtn} hitSlop={8}>
              <ChevronLeft size={18} color={ACCENT_INK} strokeWidth={2} />
              <Text style={styles.navText}>Prev</Text>
            </Pressable>
            <Text style={styles.footerCenter}>{chapterNumber ? `Chapter ${chapterNumber}` : 'Front matter'}</Text>
            <Pressable onPress={goToNextChapter} style={styles.navBtn} hitSlop={8}>
              <Text style={styles.navText}>Next</Text>
              <ChevronRight size={18} color={ACCENT_INK} strokeWidth={2} />
            </Pressable>
          </View>

          <HighlightEditMenu
            visible={showHighlightEditMenu}
            highlight={editingHighlight}
            onUpdateNote={handleUpdateHighlightNote}
            onClose={closeNoteEditor}
          />
          <ReadingSizeSheet
            visible={showDisplaySheet}
            onClose={() => setShowDisplaySheet(false)}
            bottomInset={insets.bottom}
            embedded
          />
        </SafeAreaView>
  );

  // Embedded (wide-layout detail pane): the reader is part of the screen —
  // no Modal, and no nested SafeAreaProvider (the app's own provider is live).
  if (embedded) return body;

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose}>
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        {body}
      </SafeAreaProvider>
    </Modal>
  );
}

const makeStyles = (tk: Tokens) => {
  const { c, colors, isDark } = tk;
  const ACCENT_INK = colors.steelDark;
  const PAGE = isDark ? '#101216' : READING_BG;
  return StyleSheet.create({
  screen: { flex: 1, backgroundColor: isDark ? c.background : PAPER },
  flex: { flex: 1, minWidth: 0 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingTop: 8, paddingBottom: 10 },
  backBtn: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.04)' },
  title: { fontFamily: fontFamily.displayBold, fontSize: 20, letterSpacing: -0.4, color: c.text },
  // Embedded pane: no back button in front, so the title carries the inset.
  titleEmbedded: { paddingLeft: 6, paddingTop: 6 },
  actionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 18, paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: c.divider },
  pageLabel: { fontFamily: fontFamily.semiBold, fontSize: 12.5, color: c.textSecondary },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  bmBtn: { width: 30, height: 30, borderRadius: 15, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  webView: { flex: 1, backgroundColor: PAGE },
  hintBar: { flexDirection: 'row', alignItems: 'center', gap: 12, marginHorizontal: 12, marginBottom: 8, backgroundColor: ACCENT_INK, borderRadius: 14, paddingVertical: 12, paddingLeft: 16, paddingRight: 10 },
  hintText: { flex: 1, color: '#fff', fontFamily: fontFamily.medium, fontSize: 13, lineHeight: 18 },
  // "Got it", as on Today's tip — a white pill here, on the dark bar.
  hintClose: { borderRadius: 10, paddingVertical: 7, paddingHorizontal: 14, backgroundColor: '#fff' },
  hintCloseText: { fontFamily: fontFamily.semiBold, fontSize: 13, color: ACCENT_INK },
  footer: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingTop: 8, borderTopWidth: 1, borderTopColor: c.divider },
  navBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 6 },
  navText: { fontFamily: fontFamily.semiBold, fontSize: 13.5, color: ACCENT_INK },
  footerCenter: { fontFamily: fontFamily.semiBold, fontSize: 12, color: c.textMuted },
  textSizeBtn: { width: 30, height: 30, borderRadius: 15, borderWidth: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: c.surface },
  textSizeLabel: { fontFamily: fontFamily.bold, fontSize: 12.5, color: c.textSecondary, letterSpacing: -0.2 },
});
};
