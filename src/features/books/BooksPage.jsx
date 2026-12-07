import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PageFlip } from 'page-flip/dist/js/page-flip.module.js';
import * as pdfjs from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { supabase } from '../../shared/supabase/client.js';

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_PAGE_TEXT = 14000;
export const READER_PROGRESS_STORAGE_KEY = 'onh_book_reader_progress_v1';
const dictionaryCache = new Map();

function readStoredReaderProgress() {
  try {
    const stored = JSON.parse(window.localStorage.getItem(READER_PROGRESS_STORAGE_KEY) || 'null');
    if (!stored) return null;
    const booksById = { ...(stored.booksById || {}) };
    if (stored.bookId && !booksById[stored.bookId]) booksById[stored.bookId] = { page: stored.page, readerMode: stored.readerMode };
    return { ...stored, booksById };
  } catch {
    return null;
  }
}

function saveReaderProgress(userId, bookId, page, readerMode, readerOpen) {
  if (!userId || !bookId) return;
  try {
    const stored = readStoredReaderProgress();
    const booksById = stored?.userId === userId ? { ...(stored.booksById || {}) } : {};
    booksById[bookId] = { ...(booksById[bookId] || {}), page, readerMode };
    window.localStorage.setItem(READER_PROGRESS_STORAGE_KEY, JSON.stringify({
      ...(stored?.userId === userId ? stored : {}),
      userId,
      bookId,
      page,
      readerMode,
      readerOpen,
      booksById
    }));
  } catch {
    // Reading continues if browser storage is unavailable.
  }
}

const STOP_WORDS = new Set('about after again against all and are because before being between but can could did does doing down each for from have how into its more most not of on once only other our out page same should some such than that the their them then there these they this those through too under using was were what when where which while who why will with would your'.split(' '));

function pageSentences(text) {
  return String(text || '').match(/[^.!?]+[.!?]+|[^.!?]+$/g)?.map(sentence => sentence.trim()).filter(sentence => sentence.length > 25) || [];
}

function localPageSummary(text) {
  const sentences = pageSentences(text);
  if (!sentences.length) return String(text || '').slice(0, 1200);
  const terms = String(text).toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [];
  const frequency = new Map();
  for (const term of terms) if (!STOP_WORDS.has(term)) frequency.set(term, (frequency.get(term) || 0) + 1);
  return sentences.map((sentence, index) => {
    const words = sentence.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [];
    const score = words.reduce((sum, word) => sum + (frequency.get(word) || 0), 0) / Math.max(1, words.length);
    return { sentence, index, score };
  }).sort((a, b) => b.score - a.score).slice(0, Math.min(4, sentences.length)).sort((a, b) => a.index - b.index).map(item => `• ${item.sentence}`).join('\n');
}

function formatExtractedPage(content) {
  const items = content.items.filter(item => item.str?.trim());
  const positioned = items.map(item => ({
    text: item.str.trim(),
    x: Number(item.transform?.[4]) || 0,
    y: Number(item.transform?.[5]) || 0,
    height: Number(item.height) || 12,
    hasEOL: Boolean(item.hasEOL)
  }));

  if (!positioned.length) return '';
  if (positioned.every(item => item.y === 0)) {
    return positioned.map(item => `${item.text}${item.hasEOL ? '\n' : ' '}`).join(' ')
      .replace(/-\s*\n\s*(?=[\p{Ll}])/gu, '')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  positioned.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  for (const item of positioned) {
    const line = lines.at(-1);
    const sameLineTolerance = Math.max(2, Math.min(item.height, line?.height || item.height) * 0.4);
    if (line && Math.abs(line.y - item.y) <= sameLineTolerance) {
      line.items.push(item);
      line.height = Math.max(line.height, item.height);
    } else {
      lines.push({ y: item.y, height: item.height, items: [item] });
    }
  }

  const textLines = lines.map(line => line.items.sort((a, b) => a.x - b.x)
    .map(item => item.text).join(' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const gaps = lines.slice(1).map((line, index) => Math.max(0, lines[index].y - line.y)).filter(gap => gap > 1);
  const sortedGaps = [...gaps].sort((a, b) => a - b);
  const typicalGap = sortedGaps.length ? sortedGaps[Math.floor(sortedGaps.length / 2)] : 12;
  const paragraphGap = Math.max(typicalGap * 1.65, 12);
  const paragraphs = [];
  let paragraph = '';

  lines.forEach((line, index) => {
    const nextText = textLines[index];
    if (!nextText) return;
    if (paragraph && index > 0) {
      const gap = lines[index - 1].y - line.y;
      if (gap > paragraphGap) {
        paragraphs.push(paragraph.trim());
        paragraph = '';
      }
    }
    if (paragraph.endsWith('-') && /^[\p{Ll}]/u.test(nextText)) {
      paragraph = `${paragraph.slice(0, -1)}${nextText}`;
    } else {
      paragraph = `${paragraph}${paragraph ? ' ' : ''}${nextText}`;
    }
  });
  if (paragraph.trim()) paragraphs.push(paragraph.trim());
  return paragraphs.join('\n\n').replace(/\s+([,.;:!?])/g, '$1').trim();
}

function friendlyError(error) {
  const message = String(error?.message || '');
  if (error?.code === 'PGRST205' || /could not find the table ['"]?public\.user_books/i.test(message)) {
    return 'Book storage is not set up in Supabase yet. Run supabase/migrations/202612070001_user_books.sql in your Supabase SQL Editor, then refresh this page.';
  }
  if (/bucket not found/i.test(message) || (error?.statusCode === '404' && /bucket/i.test(message))) {
    return 'The user-books bucket is missing from the Supabase project this app is connected to. Run supabase/migrations/202612070002_ensure_user_books_bucket.sql in that project’s SQL Editor, then try again.';
  }
  if (error?.message?.includes('row-level security')) return 'Your account cannot access this file. Sign in again and retry.';
  return message || 'Something went wrong. Please try again.';
}

function readableBookTitle(title) {
  return String(title || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

function PdfCanvasPage({ pdf, pageNumber, zoom }) {
  const stageRef = useRef(null);
  const pageFrameRef = useRef(null);
  const canvasRef = useRef(null);
  const textLayerRef = useRef(null);
  const [stageWidth, setStageWidth] = useState(0);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(entries => setStageWidth(entries[0]?.contentRect.width || 0));
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!stageRef.current) return;
    stageRef.current.scrollTop = 0;
    stageRef.current.scrollLeft = 0;
  }, [pageNumber]);

  useEffect(() => {
    if (!pdf || !stageWidth || !canvasRef.current) return undefined;
    let renderTask;
    let textLayer;
    let cancelled = false;
    (async () => {
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled || !canvasRef.current || !pageFrameRef.current || !textLayerRef.current) return;
        const baseViewport = page.getViewport({ scale: 1 });
        const scale = Math.max(0.5, stageWidth / baseViewport.width) * zoom;
        const viewport = page.getViewport({ scale });
        const frame = pageFrameRef.current;
        const canvas = canvasRef.current;
        const textLayerContainer = textLayerRef.current;
        frame.style.width = `${viewport.width}px`;
        frame.style.height = `${viewport.height}px`;
        textLayerContainer.style.setProperty('--total-scale-factor', String(scale));
        textLayerContainer.style.setProperty('--scale-round-x', '1px');
        textLayerContainer.style.setProperty('--scale-round-y', '1px');
        textLayerContainer.replaceChildren();
        const context = canvas.getContext('2d', { alpha: false });
        const displayPixelRatio = Math.min(window.devicePixelRatio || 1, 3);
        const maxCanvasPixels = 24_000_000;
        const pixelRatio = Math.max(1, Math.min(displayPixelRatio, Math.sqrt(maxCanvasPixels / (viewport.width * viewport.height))));
        canvas.width = Math.floor(viewport.width * pixelRatio);
        canvas.height = Math.floor(viewport.height * pixelRatio);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        renderTask = page.render({ canvasContext: context, viewport, transform: pixelRatio === 1 ? null : [pixelRatio, 0, 0, pixelRatio, 0, 0] });
        const textContent = await page.getTextContent();
        if (cancelled) return;
        textLayer = new pdfjs.TextLayer({ textContentSource: textContent, container: textLayerContainer, viewport });
        await Promise.all([renderTask.promise, textLayer.render()]);
      } catch (error) {
        if (!cancelled && error?.name !== 'RenderingCancelledException' && error?.name !== 'AbortException') console.error('Could not render PDF page:', error?.name || 'Unknown error');
      }
    })();
    return () => { cancelled = true; renderTask?.cancel(); textLayer?.cancel(); };
  }, [pdf, pageNumber, stageWidth, zoom]);

  return <div className="reader-pdf-stage" ref={stageRef} aria-label={`PDF page ${pageNumber}`}><div className="reader-pdf-page-frame" ref={pageFrameRef}><canvas ref={canvasRef} /><div className="reader-pdf-text-layer textLayer" ref={textLayerRef} aria-label="Selectable PDF text" /></div></div>;
}

const FLIP_PAGE_WIDTH = 720;
const FLIP_PAGE_HEIGHT = 1000;

async function renderPdfFlipPage(pdf, pageNumber) {
  const pdfPage = await pdf.getPage(pageNumber);
  const sourceViewport = pdfPage.getViewport({ scale: 1 });
  const pixelRatio = Math.min(2.2, Math.max(1, window.devicePixelRatio || 1));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(FLIP_PAGE_WIDTH * pixelRatio);
  canvas.height = Math.round(FLIP_PAGE_HEIGHT * pixelRatio);
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  const scale = Math.min(canvas.width / sourceViewport.width, canvas.height / sourceViewport.height);
  const viewport = pdfPage.getViewport({ scale });
  const left = (canvas.width - viewport.width) / 2;
  const top = (canvas.height - viewport.height) / 2;
  await pdfPage.render({ canvasContext: context, viewport, transform: [1, 0, 0, 1, left, top] }).promise;
  const image = canvas.toDataURL('image/jpeg', 0.9);
  canvas.width = 0;
  canvas.height = 0;
  pdfPage.cleanup?.();
  return image;
}

async function createTextFlipPages(pdf, centerPage) {
  return Promise.all([-1, 0, 1].map(async offset => {
    const number = Math.max(1, Math.min(pdf.numPages, centerPage + offset));
    let text = '';
    try {
      const page = await pdf.getPage(number);
      text = formatExtractedPage(await page.getTextContent()).slice(0, MAX_PAGE_TEXT);
    } catch {
      text = 'Text could not be extracted from this page.';
    }
    const element = document.createElement('article');
    element.className = 'reader-pageflip-text-page';
    element.dataset.page = String(number);
    element.textContent = text || 'No selectable text was found on this page. Scanned image PDFs are not readable as text yet.';
    return element;
  }));
}

function BookPageFlipSurface({ pdf, pageNumber, zoom, mode, onPageChange, onClick, onKeyDown, onPageTouchStart, onPageTouchEnd, onTextTouchStart, onTextTouchMove, onTextTouchEnd, onTextContextMenu }) {
  const shellRef = useRef(null);
  const mountRef = useRef(null);
  const pageFlipRef = useRef(null);
  const applyWindowRef = useRef(null);
  const basePageRef = useRef(pageNumber);
  const loadedZoomRef = useRef(zoom);
  const suppressFlipRef = useRef(true);
  const updatingRef = useRef(false);
  const updateSequenceRef = useRef(0);
  const onPageChangeRef = useRef(onPageChange);
  const [preparing, setPreparing] = useState(true);
  onPageChangeRef.current = onPageChange;

  useEffect(() => {
    const shell = shellRef.current;
    const mount = mountRef.current;
    if (!shell || !mount || !pdf) return undefined;
    let cancelled = false;
    const width = Math.max(240, Math.min(FLIP_PAGE_WIDTH, shell.clientWidth || window.innerWidth));
    const height = width * (FLIP_PAGE_HEIGHT / FLIP_PAGE_WIDTH);
    const availableHeight = Math.max(240, shell.clientHeight || window.innerHeight - 200);
    const scale = Math.min(1, availableHeight / height);
    const pageWidth = Math.round(width * scale);
    const pageHeight = Math.round(height * scale);
    const root = document.createElement('div');
    root.className = 'reader-pageflip-book';
    root.style.width = `${pageWidth}px`;
    root.style.height = `${pageHeight}px`;
    root.style.transform = `scale(${zoom})`;
    root.style.transformOrigin = 'center center';
    mount.replaceChildren(root);
    basePageRef.current = pageNumber;
    loadedZoomRef.current = zoom;
    suppressFlipRef.current = true;
    updatingRef.current = false;
    setPreparing(true);
    let pagesLoaded = false;

    const pageFlip = new PageFlip(root, {
      width: pageWidth,
      height: pageHeight,
      size: 'fixed',
      minWidth: pageWidth,
      maxWidth: pageWidth,
      minHeight: pageHeight,
      maxHeight: pageHeight,
      startPage: 1,
      drawShadow: true,
      maxShadowOpacity: 0.65,
      flippingTime: window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 1 : 760,
      usePortrait: true,
      showCover: false,
      autoSize: false,
      mobileScrollSupport: false,
      useMouseEvents: true,
      showPageCorners: true,
      disableFlipByClick: true,
      swipeDistance: 28
    });
    pageFlipRef.current = pageFlip;

    const applyWindow = async centerPage => {
      const sequence = ++updateSequenceRef.current;
      updatingRef.current = true;
      setPreparing(true);
      try {
        const pages = mode === 'pdf'
          ? await Promise.all([-1, 0, 1].map(offset => renderPdfFlipPage(pdf, Math.max(1, Math.min(pdf.numPages, centerPage + offset)))))
          : await createTextFlipPages(pdf, centerPage);
        if (cancelled || sequence !== updateSequenceRef.current) return;
        suppressFlipRef.current = true;
        if (!pagesLoaded) {
          if (mode === 'pdf') pageFlip.loadFromImages(pages);
          else pageFlip.loadFromHTML(pages);
          pagesLoaded = true;
        } else if (mode === 'pdf') {
          pageFlip.updateFromImages(pages);
        } else {
          pageFlip.updateFromHtml(pages);
        }
        pageFlip.turnToPage(1);
        basePageRef.current = centerPage;
        loadedZoomRef.current = zoom;
        requestAnimationFrame(() => {
          if (cancelled || sequence !== updateSequenceRef.current) return;
          suppressFlipRef.current = false;
          updatingRef.current = false;
          setPreparing(false);
        });
      } catch (flipError) {
        if (!cancelled) {
          console.error('Could not prepare page-turn animation:', flipError);
          suppressFlipRef.current = false;
          updatingRef.current = false;
          setPreparing(false);
        }
      }
    };
    applyWindowRef.current = applyWindow;

    pageFlip.on('flip', event => {
      if (cancelled || suppressFlipRef.current || updatingRef.current) return;
      const offset = Number(event.data) - 1;
      if (!Number.isInteger(offset) || offset === 0) return;
      const targetPage = basePageRef.current + offset;
      if (targetPage < 1 || targetPage > pdf.numPages) {
        suppressFlipRef.current = true;
        pageFlip.turnToPage(1);
        requestAnimationFrame(() => { suppressFlipRef.current = false; });
        return;
      }
      basePageRef.current = targetPage;
      onPageChangeRef.current?.(targetPage);
      applyWindow(targetPage);
    });

    applyWindow(pageNumber);
    return () => {
      cancelled = true;
      updateSequenceRef.current += 1;
      pageFlip.off('flip');
      try { pageFlip.destroy(); } catch { mount.replaceChildren(); }
      if (pageFlipRef.current === pageFlip) pageFlipRef.current = null;
      if (applyWindowRef.current === applyWindow) applyWindowRef.current = null;
      mount.replaceChildren();
    };
  }, [pdf, mode]);

  useEffect(() => {
    const pageFlip = pageFlipRef.current;
    const mount = mountRef.current;
    if (!pageFlip || !mount || preparing) return;
    const root = mount.querySelector('.reader-pageflip-book');
    if (root) root.style.transform = `scale(${zoom})`;
    if (pageNumber === basePageRef.current && zoom === loadedZoomRef.current) return;
    if (pageNumber !== basePageRef.current) {
      // External page jumps update the page window without animating through every page.
      applyWindowRef.current?.(pageNumber);
      return;
    }
    loadedZoomRef.current = zoom;
  }, [pageNumber, zoom, preparing]);

  return <div ref={shellRef} className={`reader-pdf-viewer reader-pageflip-shell${mode === 'text' ? ' reader-pageflip-text-shell' : ''}`} role="region" tabIndex={0} onClick={onClick} onKeyDown={onKeyDown} onTouchStart={event => { onPageTouchStart?.(event); onTextTouchStart?.(event); }} onTouchMove={onTextTouchMove} onTouchEnd={event => { onPageTouchEnd?.(event); onTextTouchEnd?.(event); }} onTouchCancel={event => { onPageTouchEnd?.(event); onTextTouchEnd?.(event); }} onContextMenu={onTextContextMenu} aria-label={mode === 'pdf' ? 'PDF book page. Drag or swipe the page edge to turn pages. Tap to hide or show reader controls.' : 'Readable book page. Drag or swipe the page edge to turn pages. Long-press or double-tap a word for its definition.'}>
    <div className="reader-pageflip-mount" ref={mountRef} />
    {preparing && <div className="reader-pageflip-loading" role="status">Preparing page…</div>}
  </div>;
}

export default function BooksPage({ hidden = false, authUser, authLoading = false, onRequireLogin, onReaderOpenChange }) {
  const [books, setBooks] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [bookPendingRemoval, setBookPendingRemoval] = useState(null);
  const [documentHandle, setDocumentHandle] = useState(null);
  const [readerMode, setReaderMode] = useState('pdf');
  const [readerChromeVisible, setReaderChromeVisible] = useState(true);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [pageText, setPageText] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uploadStatus, setUploadStatus] = useState('');
  const [uploadFileName, setUploadFileName] = useState('');
  const [uploadFileSize, setUploadFileSize] = useState(0);
  const [error, setError] = useState('');
  const [question, setQuestion] = useState('');
  const [readerConversation, setReaderConversation] = useState([]);
  const [answerKind, setAnswerKind] = useState('summary');
  const [assistantBusy, setAssistantBusy] = useState(false);
  const [assistantSheetOpen, setAssistantSheetOpen] = useState(false);
  const [dictionaryLookup, setDictionaryLookup] = useState(null);
  const [zoom, setZoom] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const fileInput = useRef(null);
  const pdfRef = useRef(null);
  const readerDocumentRef = useRef(null);
  const readerSheetContentRef = useRef(null);
  const dictionaryPopoverRef = useRef(null);
  const dictionaryTouchStartRef = useRef(null);
  const readerSurfaceTouchRef = useRef(null);
  const readerLastTapRef = useRef(null);
  const dictionaryLongPressTimerRef = useRef(null);
  const dictionaryRequestIdRef = useRef(0);
  const restoredReaderForUserRef = useRef('');
  const ignoreReaderClickUntilRef = useRef(0);

  useEffect(() => () => {
    pdfRef.current?.destroy?.();
  }, []);

  useEffect(() => {
    if (assistantSheetOpen && readerSheetContentRef.current) {
      readerSheetContentRef.current.scrollTop = readerSheetContentRef.current.scrollHeight;
    }
  }, [readerConversation, assistantBusy, assistantSheetOpen]);

  useEffect(() => {
    if (!dictionaryLookup) return undefined;
    const dismiss = event => {
      if (event.type === 'keydown' && event.key === 'Escape') {
        setDictionaryLookup(null);
        return;
      }
      if (event.type === 'pointerdown' && dictionaryPopoverRef.current?.contains(event.target)) return;
      if (event.type === 'scroll' && dictionaryPopoverRef.current?.contains(event.target)) return;
      if (event.type === 'scroll' || event.type === 'resize' || event.type === 'pointerdown') setDictionaryLookup(null);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', dismiss);
    document.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', dismiss);
      document.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [dictionaryLookup]);

  useEffect(() => () => window.clearTimeout(dictionaryLongPressTimerRef.current), []);

  useEffect(() => {
    const updateFullscreen = () => setIsFullscreen(document.fullscreenElement === readerDocumentRef.current);
    document.addEventListener('fullscreenchange', updateFullscreen);
    return () => document.removeEventListener('fullscreenchange', updateFullscreen);
  }, []);

  const loadBooks = useCallback(async () => {
    if (!supabase || !authUser) { setBooks([]); return; }
    setLoading(true);
    setError('');
    const { data, error: queryError } = await supabase.from('user_books')
      .select('id,title,storage_path,file_size,page_count,created_at')
      .order('created_at', { ascending: false });
    if (queryError) setError(friendlyError(queryError));
    else {
      setBooks(data || []);
      setSelectedId(current => (data || []).some(book => book.id === current) ? current : '');
    }
    setLoading(false);
  }, [authUser]);

  useEffect(() => { loadBooks(); }, [loadBooks]);

  const readPage = useCallback(async (pdf, page) => {
    if (!pdf) return;
    const targetPage = Math.max(1, Math.min(pdf.numPages, Math.trunc(Number(page) || 1)));
    setPageNumber(targetPage);
    setPageInput(String(targetPage));
    setPageText('');
    setError('');
    try {
      const pdfPage = await pdf.getPage(targetPage);
      const content = await pdfPage.getTextContent();
      const text = formatExtractedPage(content);
      setPageText(text.slice(0, MAX_PAGE_TEXT));
    } catch (readError) { setError(friendlyError(readError)); }
  }, []);

  async function openBook(book, requestedPage, requestedMode) {
    if (!supabase || !authUser) { onRequireLogin?.('Sign in to upload and read your books.'); return; }
    const savedProgress = readStoredReaderProgress();
    const bookProgress = savedProgress?.userId === authUser.id ? savedProgress.booksById?.[book.id] : null;
    const startPage = requestedPage ?? (bookProgress?.page || 1);
    const startMode = requestedMode ?? (bookProgress?.readerMode || 'pdf');
    setBusy(true);
    setError('');
    setReaderConversation([]);
    setQuestion('');
    setReaderChromeVisible(true);
    setDocumentHandle(null);
    setPageText('');
    try {
      const { data, error: downloadError } = await supabase.storage.from('user-books').download(book.storage_path);
      if (downloadError) throw downloadError;
      pdfRef.current?.destroy?.();
      pdfRef.current = null;
      const bytes = new Uint8Array(await data.arrayBuffer());
      const pdf = await pdfjs.getDocument({ data: bytes }).promise;
      pdfRef.current = pdf;
      setDocumentHandle({ pdf, book });
      onReaderOpenChange?.(true);
      setSelectedId(book.id);
      setReaderMode(startMode === 'text' ? 'text' : 'pdf');
      await readPage(pdf, startPage);
    } catch (openError) { setError(friendlyError(openError)); }
    finally { setBusy(false); }
  }

  useEffect(() => {
    if (authLoading || !authUser?.id || loading || !books.length || restoredReaderForUserRef.current === authUser.id) return;
    restoredReaderForUserRef.current = authUser.id;
    const progress = readStoredReaderProgress();
    if (progress?.userId !== authUser.id || !progress.readerOpen || !progress.bookId) return;
    const book = books.find(item => item.id === progress.bookId);
    if (!book) {
      saveReaderProgress(authUser.id, progress.bookId, progress.page, progress.readerMode, false);
      return;
    }
    const bookProgress = progress.booksById?.[book.id] || progress;
    openBook(book, bookProgress.page, bookProgress.readerMode);
  }, [authLoading, authUser?.id, books, loading]);

  useEffect(() => {
    if (!authUser?.id || !documentHandle?.book?.id) return;
    saveReaderProgress(authUser.id, documentHandle.book.id, pageNumber, readerMode, true);
  }, [authUser?.id, documentHandle?.book?.id, pageNumber, readerMode]);

  async function uploadBook(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!authUser || !supabase) { onRequireLogin?.('Sign in to upload and read your books.'); return; }
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) { setError('Choose a PDF file.'); return; }
    if (file.size > MAX_FILE_BYTES) { setError('This PDF is larger than 50 MB. Choose a smaller file.'); return; }
    setUploadFileName(file.name);
    setUploadFileSize(file.size);
    setUploadStatus('Preparing your PDF…');
    setBusy(true);
    setError('');
    try {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user?.id) throw new Error('Your sign-in has expired. Sign in again to upload a book.');
      const id = crypto.randomUUID();
      const path = `${session.user.id}/${id}.pdf`;
      setUploadStatus('Uploading your PDF…');
      const { error: uploadError } = await supabase.storage.from('user-books').upload(path, file, { contentType: 'application/pdf', upsert: false });
      if (uploadError) throw uploadError;
      const title = file.name.replace(/\.pdf$/i, '').trim().slice(0, 180) || 'Untitled book';
      setUploadStatus('Adding it to your bookshelf…');
      const { data, error: insertError } = await supabase.from('user_books').insert({ id, title, storage_path: path, file_size: file.size }).select('id,title,storage_path,file_size,page_count,created_at').single();
      if (insertError) {
        await supabase.storage.from('user-books').remove([path]);
        throw insertError;
      }
      setBooks(current => [data, ...current]);
      setUploadStatus('Opening your book…');
      await openBook(data);
    } catch (uploadError) { setError(friendlyError(uploadError)); }
    finally {
      if (fileInput.current) fileInput.current.value = '';
      setUploadStatus('');
      setUploadFileName('');
      setUploadFileSize(0);
      setBusy(false);
    }
  }

  async function removeBook(book) {
    setBusy(true);
    setError('');
    const { error: storageError } = await supabase.storage.from('user-books').remove([book.storage_path]);
    if (storageError) { setError(friendlyError(storageError)); setBookPendingRemoval(null); setBusy(false); return; }
    const { error: rowError } = await supabase.from('user_books').delete().eq('id', book.id);
    if (rowError) { setError(friendlyError(rowError)); setBookPendingRemoval(null); setBusy(false); return; }
    setBooks(current => current.filter(item => item.id !== book.id));
    if (selectedId === book.id) {
      setSelectedId(''); setDocumentHandle(null); setPageText(''); setReaderConversation([]);
      pdfRef.current?.destroy?.();
      pdfRef.current = null;
      onReaderOpenChange?.(false);
    }
    setBookPendingRemoval(null);
    setBusy(false);
  }

  function markReaderClosed() {
    if (!authUser?.id || !documentHandle?.book?.id) return;
    saveReaderProgress(authUser.id, documentHandle.book.id, pageNumber, readerMode, false);
  }

  async function askBook(event, mode) {
    event.preventDefault();
    if (!authUser) { onRequireLogin?.('Sign in to ask for a page summary or ask questions about your book.'); return; }
    if (mode === 'summary' && !pageText) {
      setError('This page has no extractable text. It may be a scanned image PDF.');
      setAnswerKind('summary');
      setAssistantSheetOpen(true);
      return;
    }
    if (mode === 'question' && !question.trim()) return;
    setError('');
    setAssistantSheetOpen(true);
    setAnswerKind(mode);
    if (mode === 'summary') {
      setReaderConversation(current => [...current, { role: 'assistant', kind: 'summary', text: localPageSummary(pageText), page: pageNumber }]);
      return;
    }
    const currentQuestion = question.trim();
    const history = readerConversation.map(message => ({ role: message.role, text: message.text, page: message.page }));
    setReaderConversation(current => [...current, { role: 'user', text: currentQuestion, page: pageNumber }]);
    setQuestion('');
    setAssistantBusy(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const response = await fetch('/api/reader-assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` },
        body: JSON.stringify({ title: documentHandle?.book.title, page: pageNumber, pageText, question: currentQuestion, history })
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not prepare an answer.');
      setReaderConversation(current => [...current, { role: 'assistant', kind: 'answer', text: payload.answer || 'No answer was returned.', page: pageNumber, sources: payload.sources || [] }]);
    } catch (assistantError) { setError(friendlyError(assistantError)); }
    finally { setAssistantBusy(false); }
  }

  function toggleReaderChrome() {
    if (Date.now() < ignoreReaderClickUntilRef.current) return;
    if (window.getSelection?.()?.toString()) return;
    setReaderChromeVisible(visible => !visible);
  }

  function getWordAtPoint(x, y) {
    const readableText = readerDocumentRef.current?.querySelector('.reader-text, .reader-pdf-text-layer, .reader-pageflip-text-page');
    if (!readableText) return null;
    let range = document.caretRangeFromPoint?.(x, y);
    if (!range && document.caretPositionFromPoint) {
      const caret = document.caretPositionFromPoint(x, y);
      if (caret) {
        range = document.createRange();
        range.setStart(caret.offsetNode, caret.offset);
        range.collapse(true);
      }
    }
    if (!range || !readableText.contains(range.startContainer) || range.startContainer.nodeType !== Node.TEXT_NODE) return null;
    const node = range.startContainer;
    const text = node.textContent || '';
    const offset = range.startOffset;
    const isWordChar = character => /[\p{L}\p{M}\p{N}'’\-]/u.test(character || '');
    if (!isWordChar(text[offset]) && !isWordChar(text[offset - 1])) return null;
    let start = Math.min(offset, text.length - 1);
    if (!isWordChar(text[start])) start -= 1;
    let end = start + 1;
    while (start > 0 && isWordChar(text[start - 1])) start -= 1;
    while (end < text.length && isWordChar(text[end])) end += 1;
    const word = text.slice(start, end).replace(/^['’\-]+|['’\-]+$/g, '');
    if (!word || !/[\p{L}]/u.test(word)) return null;
    const wordRange = document.createRange();
    wordRange.setStart(node, start);
    wordRange.setEnd(node, end);
    return { word, rect: wordRange.getBoundingClientRect(), range: wordRange };
  }

  async function showWordDefinition(word, rect) {
    const normalizedWord = String(word || '').trim().replace(/^['’\-]+|['’\-]+$/g, '');
    if (!normalizedWord || normalizedWord.length > 60) return;
    const width = Math.min(340, window.innerWidth - 24);
    const estimatedHeight = Math.min(300, window.innerHeight * 0.42);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    let top = rect.bottom + 9;
    if (top + estimatedHeight > window.innerHeight - 12) top = Math.max(12, rect.top - estimatedHeight - 9);
    const requestId = ++dictionaryRequestIdRef.current;
    const cached = dictionaryCache.get(normalizedWord.toLocaleLowerCase());
    setDictionaryLookup({ word: normalizedWord, position: { left, top }, loading: !cached, ...(cached || {}) });
    if (cached) return;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(normalizedWord)}`, { signal: controller.signal });
      if (!response.ok) {
        if (requestId === dictionaryRequestIdRef.current) setDictionaryLookup(current => current ? { ...current, loading: false, error: response.status === 404 ? `No English definition found for “${normalizedWord}”.` : 'The dictionary is temporarily unavailable. Please try again.' } : current);
        return;
      }
      const entries = await response.json();
      const firstEntry = entries?.[0];
      const meanings = (entries || []).flatMap(entry => (entry.meanings || []).flatMap(meaning => (meaning.definitions || []).map(definition => ({ partOfSpeech: meaning.partOfSpeech, definition: definition.definition, example: definition.example }))));
      const result = { phonetic: firstEntry?.phonetic || firstEntry?.phonetics?.find(item => item.text)?.text || '', definitions: meanings.slice(0, 5) };
      if (!result.definitions.length) throw new Error('No definition was returned.');
      dictionaryCache.set(normalizedWord.toLocaleLowerCase(), result);
      if (requestId === dictionaryRequestIdRef.current) setDictionaryLookup(current => current ? { ...current, ...result, loading: false } : current);
    } catch {
      if (requestId === dictionaryRequestIdRef.current) setDictionaryLookup(current => current ? { ...current, loading: false, error: 'The dictionary is temporarily unavailable. Please try again.' } : current);
    } finally { window.clearTimeout(timeoutId); }
  }

  function lookupWordAtPoint(x, y) {
    const selection = window.getSelection?.();
    const selectedWord = selection?.toString().trim();
    const selectedRange = selection?.rangeCount ? selection.getRangeAt(0) : null;
    if (selectedWord && !/\s/u.test(selectedWord) && selectedRange && readerDocumentRef.current?.querySelector('.reader-text, .reader-pdf-text-layer, .reader-pageflip-text-page')?.contains(selectedRange.commonAncestorContainer)) {
      showWordDefinition(selectedWord, selectedRange.getBoundingClientRect());
      return;
    }
    const match = getWordAtPoint(x, y);
    if (match) {
      selection?.removeAllRanges();
      selection?.addRange(match.range);
      showWordDefinition(match.word, match.rect);
    }
  }

  function handleReadableTextClick(event) {
    if (Date.now() < ignoreReaderClickUntilRef.current) return;
    const now = Date.now();
    const previousTap = readerLastTapRef.current;
    const isQuickRepeat = previousTap && now - previousTap.time < 360 && Math.hypot(event.clientX - previousTap.x, event.clientY - previousTap.y) < 32;
    if (isQuickRepeat) {
      readerLastTapRef.current = null;
      ignoreReaderClickUntilRef.current = now + 500;
      lookupWordAtPoint(event.clientX, event.clientY);
      return;
    }
    if (window.getSelection?.()?.toString()) return;
    readerLastTapRef.current = { x: event.clientX, y: event.clientY, time: now };
    toggleReaderChrome();
  }

  function handleReadableTouchStart(event) {
    window.clearTimeout(dictionaryLongPressTimerRef.current);
    if (event.touches.length !== 1) { dictionaryTouchStartRef.current = null; return; }
    const touch = event.touches[0];
    const point = { x: touch.clientX, y: touch.clientY };
    dictionaryTouchStartRef.current = point;
    dictionaryLongPressTimerRef.current = window.setTimeout(() => {
      ignoreReaderClickUntilRef.current = Date.now() + 600;
      lookupWordAtPoint(point.x, point.y);
      dictionaryLongPressTimerRef.current = null;
    }, 600);
  }

  function handleReadableTouchMove(event) {
    const start = dictionaryTouchStartRef.current;
    const touch = event.touches[0];
    if (!start || !touch) return;
    if (Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10) window.clearTimeout(dictionaryLongPressTimerRef.current);
  }

  function handleReadableContextMenu(event) {
    event.preventDefault();
    ignoreReaderClickUntilRef.current = Date.now() + 600;
    lookupWordAtPoint(event.clientX, event.clientY);
  }

  function handlePdfViewerClick(event) {
    toggleReaderChrome();
  }

  function handleReadableTouchEnd() {
    window.clearTimeout(dictionaryLongPressTimerRef.current);
    dictionaryLongPressTimerRef.current = null;
    dictionaryTouchStartRef.current = null;
  }

  function handleReaderFlipTouchStart(event) {
    if (event.touches.length !== 1) { readerSurfaceTouchRef.current = null; return; }
    const touch = event.touches[0];
    readerSurfaceTouchRef.current = { x: touch.clientX, y: touch.clientY };
  }

  function handleReaderFlipTouchEnd(event) {
    const start = readerSurfaceTouchRef.current;
    readerSurfaceTouchRef.current = null;
    const touch = event.changedTouches?.[0];
    if (start && touch && (Math.abs(touch.clientX - start.x) > 12 || Math.abs(touch.clientY - start.y) > 12)) {
      ignoreReaderClickUntilRef.current = Date.now() + 800;
    }
  }

  function handleReaderSurfaceKey(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    toggleReaderChrome();
  }

  return <section className="books-page ui reader-page" hidden={hidden} aria-labelledby="booksTitle">
    {!documentHandle ? <>
      <header className="books-page-header reader-heading"><div><h1 id="booksTitle">My Books</h1><p>Upload PDFs, read in text mode, summarize pages, and ask Gemini questions.</p></div>
      </header>
      {authLoading && <div className="research-state reader-signin" role="status"><h2>Restoring your bookshelf…</h2></div>}
      {!authLoading && !authUser && <div className="research-state reader-signin"><h2>Your private book shelf</h2><p>Sign in to upload PDFs and keep them in your account.</p><button className="btn primary" type="button" onClick={() => onRequireLogin?.('Sign in to upload and read your books.')}>Sign in</button></div>}
      {error && <div className="note" role="alert">{error}</div>}
      {!authLoading && authUser && <>
        <div className="reader-library-title"><h2>Your books</h2><button className="reader-library-refresh-inline" type="button" onClick={loadBooks} disabled={loading} aria-label={loading ? 'Refreshing your books' : 'Refresh your books'} title={loading ? 'Refreshing your books' : 'Refresh your books'}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.6 9a7 7 0 0 1 11.6-2L20 12M4 12l2.8 5a7 7 0 0 0 11.6-2"/></svg></button>
          <input ref={fileInput} type="file" accept="application/pdf,.pdf" hidden onChange={uploadBook} />
        </div>
        {loading && books.length === 0 && <div className="research-state" role="status">Loading your books…</div>}
        {!loading && books.length === 0 && <div className="research-state"><h2>No PDFs yet</h2><p>Upload a PDF to add your first book.</p></div>}
        <div className="reader-book-grid">{books.map(book => <article className="reader-book-card" key={book.id}>
          <button type="button" className="reader-book-open" onClick={() => openBook(book)} disabled={busy}>
            <span className="reader-book-cover" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M5 4.5h11a3 3 0 0 1 3 3v12H8a3 3 0 0 1-3-3v-12Z"/><path d="M8 19.5V7.5a3 3 0 0 1 3-3M10 9h6m-6 3h6m-6 3h4"/></svg></span>
            <span className="reader-book-details"><strong>{book.title}</strong><small>{(book.file_size / (1024 * 1024)).toFixed(1)} MB · PDF</small></span>
          </button>
          <button type="button" className="reader-book-delete" aria-label={`Delete ${book.title}`} title={`Delete ${book.title}`} onClick={() => setBookPendingRemoval(book)} disabled={busy}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>
        </article>)}</div>
      <button className="reader-library-upload" type="button" onClick={() => fileInput.current?.click()} disabled={busy} aria-label={busy ? 'Uploading PDF' : 'Upload PDF'} title={busy ? 'Uploading PDF' : 'Upload PDF'}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 18.5h10a4 4 0 0 0 .4-8 6 6 0 0 0-11.5-1.2 4.6 4.6 0 0 0 1.1 9.2Z"/><path d="M12 16V10m0 0-2.8 2.8M12 10l2.8 2.8"/></svg></button>
      </>}
    </> : <>
      <div className={`reader-open-layout${readerChromeVisible ? '' : ' reader-chrome-hidden'}`} ref={readerDocumentRef}>
        <article className="reader-document reader-document-full">
          <div className="reader-sticky-toolbar">
            <header className="reader-document-header">
              <button className="reader-back-button" type="button" onClick={() => { markReaderClosed(); setDocumentHandle(null); setPageText(''); setReaderConversation([]); setAssistantSheetOpen(false); pdfRef.current?.destroy?.(); pdfRef.current = null; onReaderOpenChange?.(false); }} aria-label="Back to My Books" title="Back to My Books"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14.5 5-7 7 7 7"/></svg><span>My Books</span></button>
              <div className="reader-document-title"><h1 title={readableBookTitle(documentHandle.book.title)}>{readableBookTitle(documentHandle.book.title)}</h1></div>
              <form className="reader-page-jump" onSubmit={event => { event.preventDefault(); readPage(documentHandle.pdf, pageInput); }} aria-label="Go to a page">
                <label htmlFor="readerPageNumber">Page</label>
                <input id="readerPageNumber" type="number" inputMode="numeric" min="1" max={documentHandle.pdf.numPages} value={pageInput} onChange={event => setPageInput(event.target.value)} aria-label="Page number" />
                <span>of {documentHandle.pdf.numPages}</span>
                <button type="submit" aria-label="Go to page">Go</button>
              </form>
            </header>
            <div className="reader-top-tools">
              <nav className="reader-mode-tabs" aria-label="Reading mode">
                <button type="button" className={readerMode === 'pdf' ? 'is-active' : ''} aria-pressed={readerMode === 'pdf'} onClick={() => setReaderMode('pdf')}>PDF view</button>
                <button type="button" className={readerMode === 'text' ? 'is-active' : ''} aria-pressed={readerMode === 'text'} onClick={() => setReaderMode('text')}>Readable text</button>
              </nav>
              <div className="reader-pdf-zoom" aria-label="Reader controls">
                <button className="btn" type="button" aria-label="Zoom out" title="Zoom out" disabled={zoom <= 0.6} onClick={() => setZoom(value => Math.max(0.6, Math.round((value - 0.2) * 10) / 10))}>−</button>
                <button className="btn" type="button" title="Fit page to width" onClick={() => setZoom(1)}>Fit</button>
                <button className="btn" type="button" aria-label="Zoom in" title="Zoom in" disabled={zoom >= 2.4} onClick={() => setZoom(value => Math.min(2.4, Math.round((value + 0.2) * 10) / 10))}>+</button>
                <button className="btn reader-fullscreen" type="button" onClick={() => { if (!document.fullscreenElement) { readerDocumentRef.current?.requestFullscreen?.()?.catch(() => setError('Full-screen viewing is not available in this browser.')); } else document.exitFullscreen?.(); }}>{isFullscreen ? 'Exit full screen' : 'Full screen'}</button>
              </div>
            </div>
          </div>
          <BookPageFlipSurface
            key={`${documentHandle.book.id}-${readerMode}`}
            pdf={documentHandle.pdf}
            pageNumber={pageNumber}
            zoom={zoom}
            mode={readerMode}
            onPageChange={targetPage => readPage(documentHandle.pdf, targetPage)}
            onClick={readerMode === 'pdf' ? handlePdfViewerClick : handleReadableTextClick}
            onKeyDown={handleReaderSurfaceKey}
            onPageTouchStart={handleReaderFlipTouchStart}
            onPageTouchEnd={handleReaderFlipTouchEnd}
            onTextTouchStart={readerMode === 'text' ? handleReadableTouchStart : undefined}
            onTextTouchMove={readerMode === 'text' ? handleReadableTouchMove : undefined}
            onTextTouchEnd={readerMode === 'text' ? handleReadableTouchEnd : undefined}
            onTextContextMenu={readerMode === 'text' ? handleReadableContextMenu : undefined}
          />
        </article>
        <section className="reader-action-dock" aria-label="Book actions">
          <div className="reader-action-dock-inner">
            <button className="btn reader-summary-button" type="button" onClick={event => askBook(event, 'summary')} disabled={assistantBusy || !pageText}>{assistantBusy && answerKind === 'summary' ? 'Preparing…' : 'Summarize this page'}</button>
            <form className="reader-question-form" onSubmit={event => askBook(event, 'question')}>
              <input value={question} onChange={event => setQuestion(event.target.value)} placeholder="Ask Gemini about anything…" aria-label="Ask Gemini a question" />
              <button className="btn primary reader-question-submit" type="submit" aria-label={assistantBusy && answerKind === 'question' ? 'Gemini is thinking' : 'Ask Gemini'} title="Ask Gemini" disabled={assistantBusy || !question.trim()}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4.5 4.5"/></svg></button>
            </form>
          </div>
        </section>
      </div>
    </>}
    {assistantSheetOpen && documentHandle && <div className="reader-sheet-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setAssistantSheetOpen(false); }}>
      <section className="reader-assistant-sheet" role="dialog" aria-modal="false" aria-labelledby="readerSheetTitle">
        <header><div className="reader-sheet-grabber" aria-hidden="true"/><h2 id="readerSheetTitle">{answerKind === 'summary' ? 'Page summary' : 'Ask Gemini'}</h2><button className="reader-sheet-close" type="button" aria-label="Close response" onClick={() => setAssistantSheetOpen(false)}>×</button></header>
        <div className="reader-sheet-content" ref={readerSheetContentRef} aria-live="polite">
          {readerConversation.map((message, index) => <article className={`reader-chat-message is-${message.role}`} key={`${message.role}-${message.page}-${index}`}>
            <header><strong>{message.kind === 'summary' ? 'Page summary' : message.role === 'user' ? 'You' : 'Gemini'}</strong><span>Page {message.page}</span></header>
            <p>{message.text}</p>
            {message.sources?.length > 0 && <div className="reader-chat-sources"><strong>Web sources</strong>{message.sources.map(source => <a key={source.url} href={source.url} target="_blank" rel="noreferrer">{source.title}</a>)}</div>}
          </article>)}
          {assistantBusy && <p className="reader-sheet-loading">{answerKind === 'summary' ? 'Preparing your page summary…' : 'Gemini is preparing an answer…'}</p>}
          {error && <p className="reader-error" role="alert">{error}</p>}
          {answerKind === 'question' && <p className="reader-privacy-note">The current page text and conversation are sent to Gemini. Related web searches may be used to add context.</p>}
        </div>
      </section>
    </div>}
    {dictionaryLookup && documentHandle && readerMode === 'text' && <aside className="reader-dictionary-popover" ref={dictionaryPopoverRef} role="dialog" aria-label={`Definition of ${dictionaryLookup.word}`} style={{ left: `${dictionaryLookup.position.left}px`, top: `${dictionaryLookup.position.top}px` }}>
      <header><div><h2>{dictionaryLookup.word}</h2>{dictionaryLookup.phonetic && <span>{dictionaryLookup.phonetic}</span>}</div><button type="button" aria-label="Close definition" onClick={() => setDictionaryLookup(null)}>×</button></header>
      {dictionaryLookup.loading ? <p role="status">Looking up definition…</p> : dictionaryLookup.error ? <p role="status">{dictionaryLookup.error}</p> : <ol>{dictionaryLookup.definitions?.map((definition, index) => <li key={`${definition.partOfSpeech}-${index}`}><span>{definition.partOfSpeech}</span><p>{definition.definition}</p>{definition.example && <blockquote>“{definition.example}”</blockquote>}</li>)}</ol>}
      <footer>Definitions from <a href="https://dictionaryapi.dev/" target="_blank" rel="noreferrer">Free Dictionary API</a></footer>
    </aside>}
    {uploadStatus && createPortal(
      <div className="reader-upload-overlay" role="presentation">
        <section className="reader-upload-dialog" role="status" aria-live="polite" aria-busy="true" aria-labelledby="readerUploadTitle">
          <span className="reader-upload-spinner" aria-hidden="true" />
          <h2 id="readerUploadTitle">{uploadStatus}</h2>
          <p title={uploadFileName}>{uploadFileName}</p>
          <small>{(uploadFileSize / (1024 * 1024)).toFixed(1)} MB · PDF</small>
          <div className="reader-upload-progress" aria-hidden="true"><span /></div>
          <small className="reader-upload-hint">Keep this page open while the upload finishes.</small>
        </section>
      </div>,
      document.body
    )}
    {bookPendingRemoval && createPortal(
      <div className="auth-overlay account-confirm-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !busy) setBookPendingRemoval(null); }}>
        <section className="auth-dialog account-confirm-dialog library-unsave-confirm book-delete-confirm" role="alertdialog" aria-modal="true" aria-labelledby="deleteBookTitle" aria-describedby="deleteBookDescription">
          <button className="auth-close" type="button" aria-label="Cancel deleting book" onClick={() => !busy && setBookPendingRemoval(null)} disabled={busy}>×</button>
          <div className="account-confirm-heading"><div className="account-confirm-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></div><h2 id="deleteBookTitle">Delete this book?</h2></div>
          <p className="auth-intro" id="deleteBookDescription">Delete “{bookPendingRemoval.title}” and its uploaded PDF? This can’t be undone.</p>
          <div className="account-confirm-actions">
            <button className="btn" type="button" onClick={() => setBookPendingRemoval(null)} disabled={busy}>Cancel</button>
            <button className="btn primary" type="button" onClick={() => removeBook(bookPendingRemoval)} disabled={busy}>{busy ? 'Deleting…' : 'Delete'}</button>
          </div>
        </section>
      </div>,
      document.body
    )}
  </section>;
}
