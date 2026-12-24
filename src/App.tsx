import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FilePlus2,
  FileText,
  FlipHorizontal2,
  FlipVertical2,
  ImagePlus,
  Loader2,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  ZoomIn,
  ZoomOut,
  GripVertical,
  Plus,
} from 'lucide-react';
import {
  ApplyScope,
  DEFAULT_FILTER,
  FILTER_PRESETS,
  FilterPreset,
  FilterSettings,
  PageItem,
} from './types';
import { applyFilterToDataUrl, parsePageRange } from './utils/filters';
import {
  createBlankPage,
  exportPagesToPdf,
  loadImageFile,
  loadPdfFile,
} from './utils/pdfEngine';
import { convertDocxToPages, exportPagesToDocx } from './utils/docConverter';

export default function App() {
  const [pages, setPages] = useState<PageItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [zoom, setZoom] = useState<number>(100);
  const [fileName, setFileName] = useState<string>('StudyNotes');
  const [exportQuality, setExportQuality] = useState<number>(0.88);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [busyMessage, setBusyMessage] = useState<string>('');
  const [isDragOver, setIsDragOver] = useState<boolean>(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropTargetIndex, setDropTargetIndex] = useState<number | null>(null);

  // Filter panel state
  const [draftFilter, setDraftFilter] = useState<FilterSettings>({ ...DEFAULT_FILTER });
  const [applyScope, setApplyScope] = useState<ApplyScope>('current');
  const [rangeText, setRangeText] = useState<string>('1-2');
  const [toast, setToast] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const insertInputRef = useRef<HTMLInputElement | null>(null);
  const insertAtIndexRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3000);
  }, []);

  const selectedIndex = useMemo(
    () => pages.findIndex((p) => p.id === selectedId),
    [pages, selectedId]
  );

  const selectedPage = selectedIndex >= 0 ? pages[selectedIndex] : null;

  // Keep draft filter synced when user switches selected page
  useEffect(() => {
    if (selectedPage) {
      setDraftFilter({ ...selectedPage.filter });
    }
  }, [selectedPage?.id]);

  // Process any number of uploaded PDF, image, or DOCX files
  const ingestFiles = useCallback(
    async (fileList: FileList | File[], insertAt?: number | null) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      setIsBusy(true);
      setBusyMessage(`Processing ${files.length} file${files.length > 1 ? 's' : ''}...`);
      const newPages: PageItem[] = [];

      try {
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const lower = file.name.toLowerCase();
          setBusyMessage(`Loading ${file.name} (${i + 1}/${files.length})...`);

          if (file.type === 'application/pdf' || lower.endsWith('.pdf')) {
            const pdfPages = await loadPdfFile(file, (curr, total) => {
              setBusyMessage(`Rendering ${file.name}: page ${curr}/${total}...`);
            });
            newPages.push(...pdfPages);
          } else if (
            lower.endsWith('.docx') ||
            file.type ===
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          ) {
            setBusyMessage(`Converting DOCX: ${file.name}...`);
            const docxPages = await convertDocxToPages(file);
            newPages.push(...docxPages);
          } else if (
            file.type.startsWith('image/') ||
            /\.(png|jpe?g|webp|bmp|gif)$/i.test(lower)
          ) {
            const imgPage = await loadImageFile(file);
            newPages.push(imgPage);
          }
        }

        if (newPages.length > 0) {
          setPages((prev) => {
            if (insertAt !== null && insertAt !== undefined && insertAt >= 0 && insertAt <= prev.length) {
              const next = [...prev];
              next.splice(insertAt, 0, ...newPages);
              return next;
            }
            return [...prev, ...newPages];
          });
          setSelectedId((prev) => prev ?? newPages[0].id);
          if (insertAt !== null && insertAt !== undefined) {
            setSelectedId(newPages[0].id);
          }
          showToast(`Added ${newPages.length} page${newPages.length > 1 ? 's' : ''}`);
        } else {
          showToast('No supported files found (PDF, JPG, PNG, WEBP, DOCX)');
        }
      } catch (err) {
        console.error(err);
        showToast('Error loading one or more files');
      } finally {
        setIsBusy(false);
        setBusyMessage('');
      }
    },
    [showToast]
  );

  // Add a blank page at any position (defaults to end)
  const addBlankPage = (index?: number) => {
    const blank = createBlankPage(`Blank Page ${pages.length + 1}`);
    setPages((prev) => {
      const next = [...prev];
      const pos = index !== undefined ? index : next.length;
      next.splice(pos, 0, blank);
      return next;
    });
    setSelectedId(blank.id);
    showToast(index !== undefined ? `Inserted blank page at #${index + 1}` : 'Added blank page');
  };

  // Trigger file upload targeting a specific position
  const triggerInsertUpload = (index: number) => {
    insertAtIndexRef.current = index;
    insertInputRef.current?.click();
  };

  const rotatePage = (id: string, delta: number) => {
    setPages((prev) =>
      prev.map((p) =>
        p.id === id ? { ...p, rotation: ((p.rotation + delta) % 360 + 360) % 360 } : p
      )
    );
  };

  const flipPage = (id: string, axis: 'h' | 'v') => {
    setPages((prev) =>
      prev.map((p) =>
        p.id === id
          ? {
              ...p,
              flipH: axis === 'h' ? !p.flipH : p.flipH,
              flipV: axis === 'v' ? !p.flipV : p.flipV,
            }
          : p
      )
    );
  };

  const duplicatePage = (id: string) => {
    const idx = pages.findIndex((p) => p.id === id);
    if (idx < 0) return;
    const orig = pages[idx];
    const copy: PageItem = {
      ...orig,
      id: `page-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: `${orig.name} (copy)`,
      filter: { ...orig.filter },
    };
    setPages((prev) => {
      const next = [...prev];
      next.splice(idx + 1, 0, copy);
      return next;
    });
    setSelectedId(copy.id);
    showToast('Page duplicated');
  };

  const deletePage = (id: string) => {
    const idx = pages.findIndex((p) => p.id === id);
    if (idx < 0) return;
    const next = pages.filter((p) => p.id !== id);
    setPages(next);
    if (selectedId === id) {
      const fallback = next[Math.min(idx, next.length - 1)]?.id ?? null;
      setSelectedId(fallback);
    }
    showToast('Page removed');
  };

  // Drag-and-drop page reordering
  const handleThumbDragStart = (idx: number) => setDragIndex(idx);
  const handleThumbDragOver = (e: React.DragEvent, idx: number) => {
    e.preventDefault();
    if (dragIndex !== null && dragIndex !== idx) {
      setDropTargetIndex(idx);
    }
  };
  const handleThumbDrop = (e: React.DragEvent, targetIdx: number) => {
    e.preventDefault();
    if (dragIndex === null || dragIndex === targetIdx) {
      setDragIndex(null);
      setDropTargetIndex(null);
      return;
    }
    setPages((prev) => {
      const next = [...prev];
      const [moved] = next.splice(dragIndex, 1);
      next.splice(targetIdx, 0, moved);
      return next;
    });
    setDragIndex(null);
    setDropTargetIndex(null);
  };

  // Select a preset in the filter studio
  const handleSelectPreset = (presetId: FilterPreset) => {
    const meta = FILTER_PRESETS.find((p) => p.id === presetId);
    if (!meta) return;
    setDraftFilter({
      preset: presetId,
      brightness: meta.defaults.brightness ?? 0,
      contrast: meta.defaults.contrast ?? 0,
      sharpness: meta.defaults.sharpness ?? 0,
      threshold: meta.defaults.threshold ?? 140,
    });
  };

  // Apply filter settings to Current Page, All Pages, or Range
  const handleApplyFilter = async (filterToApply: FilterSettings = draftFilter) => {
    if (pages.length === 0) return;

    let targetIndices: number[] = [];
    if (applyScope === 'current') {
      if (selectedIndex >= 0) targetIndices = [selectedIndex];
    } else if (applyScope === 'all') {
      targetIndices = pages.map((_, i) => i);
    } else {
      targetIndices = parsePageRange(rangeText, pages.length);
      if (targetIndices.length === 0) {
        showToast('Enter a valid range like 1-3, 5');
        return;
      }
    }

    setIsBusy(true);
    setBusyMessage(`Applying filter to ${targetIndices.length} page(s)...`);

    try {
      const updatedMap = new Map<string, string>();
      for (let i = 0; i < targetIndices.length; i++) {
        const idx = targetIndices[i];
        const p = pages[idx];
        setBusyMessage(`Enhancing page ${idx + 1} (${i + 1}/${targetIndices.length})...`);
        const preview = await applyFilterToDataUrl(p.originalDataUrl, filterToApply, {
          mimeType: 'image/jpeg',
          quality: 0.85,
        });
        updatedMap.set(p.id, preview);
      }

      setPages((prev) =>
        prev.map((p) =>
          updatedMap.has(p.id)
            ? {
                ...p,
                previewDataUrl: updatedMap.get(p.id)!,
                filter: { ...filterToApply },
              }
            : p
        )
      );
      showToast(
        `Applied ${FILTER_PRESETS.find((f) => f.id === filterToApply.preset)?.label ?? 'filter'} to ${targetIndices.length} page${targetIndices.length > 1 ? 's' : ''}`
      );
    } catch (err) {
      console.error(err);
      showToast('Failed to apply filter');
    } finally {
      setIsBusy(false);
      setBusyMessage('');
    }
  };

  const handleExportPdf = async () => {
    if (pages.length === 0) return;
    setIsBusy(true);
    setBusyMessage('Building PDF...');
    try {
      await exportPagesToPdf(pages, fileName, exportQuality, (curr, total) => {
        setBusyMessage(`Exporting PDF page ${curr}/${total}...`);
      });
      showToast('PDF downloaded!');
    } catch (err) {
      console.error(err);
      showToast('Failed to export PDF');
    } finally {
      setIsBusy(false);
      setBusyMessage('');
    }
  };

  const handleExportDocx = async () => {
    if (pages.length === 0) return;
    setIsBusy(true);
    setBusyMessage('Converting to DOCX...');
    try {
      await exportPagesToDocx(pages, fileName, true, (curr, total) => {
        setBusyMessage(`Building DOCX page ${curr}/${total}...`);
      });
      showToast('DOCX downloaded!');
    } catch (err) {
      console.error(err);
      showToast('Failed to export DOCX');
    } finally {
      setIsBusy(false);
      setBusyMessage('');
    }
  };

  const transformStyle = (p: PageItem): React.CSSProperties => ({
    transform: `rotate(${p.rotation}deg) scaleX(${p.flipH ? -1 : 1}) scaleY(${p.flipV ? -1 : 1})`,
    transition: 'transform 180ms ease',
  });

  return (
    <div
      className="flex h-screen flex-col overflow-hidden bg-slate-100 text-slate-900"
      onDragOver={(e) => {
        e.preventDefault();
        if (dragIndex === null) setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setIsDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragOver(false);
        if (dragIndex !== null) return;
        if (e.dataTransfer.files?.length) {
          ingestFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Hidden file inputs */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".pdf,.docx,image/*"
        className="hidden"
        onChange={(e) => {
          if (e.target.files) ingestFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={insertInputRef}
        type="file"
        multiple
        accept=".pdf,.docx,image/*"
        className="hidden"
        onChange={(e) => {
          if (e.target.files) ingestFiles(e.target.files, insertAtIndexRef.current);
          insertAtIndexRef.current = null;
          e.target.value = '';
        }}
      />

      {/* TOP HEADER BAR */}
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4 shadow-xs">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-sm">
            <FileText className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-sm font-bold leading-tight text-slate-900">
              StudyPDF Studio
            </h1>
            <p className="text-[11px] text-slate-500">
              Unlimited local uploads • Edit • Enhance • Convert
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
          >
            <Upload className="h-3.5 w-3.5" />
            Upload Files
          </button>

          <button
            onClick={() => addBlankPage()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
          >
            <FilePlus2 className="h-3.5 w-3.5" />
            Blank Page
          </button>

          <div className="mx-1 h-5 w-px bg-slate-200" />

          <button
            onClick={handleExportDocx}
            disabled={pages.length === 0 || isBusy}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Download className="h-3.5 w-3.5" />
            Export DOCX
          </button>

          <button
            onClick={handleExportPdf}
            disabled={pages.length === 0 || isBusy}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Download className="h-3.5 w-3.5" />
            Save PDF
          </button>
        </div>
      </header>

      {/* MAIN 3-PANE WORKSPACE */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* LEFT SIDEBAR: Page Thumbnails */}
        <aside className="flex w-60 shrink-0 flex-col border-r border-slate-200 bg-white">
          <div className="flex items-center justify-between border-b border-slate-100 px-3 py-2.5">
            <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Pages ({pages.length})
            </span>
            {pages.length > 0 && (
              <button
                onClick={() => {
                  setPages([]);
                  setSelectedId(null);
                  showToast('Cleared all pages');
                }}
                className="cursor-pointer text-[11px] font-medium text-rose-600 hover:underline"
              >
                Clear all
              </button>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-3">
            {pages.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-200 p-4 text-center text-xs text-slate-400">
                No pages yet. Upload PDFs, images, or DOCX files.
              </div>
            ) : (
              <div className="space-y-1">
                {/* Insert at top */}
                <button
                  onClick={() => triggerInsertUpload(0)}
                  className="flex w-full cursor-pointer items-center justify-center gap-1 rounded py-1 text-[10px] font-medium text-slate-400 opacity-60 transition hover:bg-indigo-50 hover:text-indigo-600 hover:opacity-100"
                  title="Insert upload at start"
                >
                  <Plus className="h-3 w-3" /> Insert at start
                </button>

                {pages.map((p, idx) => {
                  const active = p.id === selectedId;
                  const isTarget = dropTargetIndex === idx;
                  return (
                    <div key={p.id}>
                      <div
                        draggable
                        onDragStart={() => handleThumbDragStart(idx)}
                        onDragOver={(e) => handleThumbDragOver(e, idx)}
                        onDrop={(e) => handleThumbDrop(e, idx)}
                        onDragEnd={() => {
                          setDragIndex(null);
                          setDropTargetIndex(null);
                        }}
                        onClick={() => setSelectedId(p.id)}
                        className={`group relative cursor-pointer rounded-xl border p-2 transition ${
                          active
                            ? 'border-indigo-500 bg-indigo-50/60 ring-2 ring-indigo-500/20'
                            : 'border-slate-200 bg-slate-50 hover:border-slate-300'
                        } ${isTarget ? 'border-t-2 border-t-indigo-600' : ''}`}
                      >
                        <div className="mb-1.5 flex items-center justify-between">
                          <div className="flex items-center gap-1 text-[11px] font-semibold text-slate-600">
                            <GripVertical className="h-3.5 w-3.5 text-slate-300 group-hover:text-slate-500" />
                            <span>{idx + 1}</span>
                            {p.filter.preset !== 'original' && (
                              <span className="rounded bg-indigo-100 px-1 py-0.5 text-[9px] font-semibold text-indigo-700">
                                {FILTER_PRESETS.find((f) => f.id === p.filter.preset)?.label}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                addBlankPage(idx + 1);
                              }}
                              title="Insert blank page after"
                              className="cursor-pointer rounded p-1 text-slate-500 hover:bg-white hover:text-indigo-600"
                            >
                              <FilePlus2 className="h-3 w-3" />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                triggerInsertUpload(idx + 1);
                              }}
                              title="Insert uploaded file after"
                              className="cursor-pointer rounded p-1 text-slate-500 hover:bg-white hover:text-indigo-600"
                            >
                              <ImagePlus className="h-3 w-3" />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                deletePage(p.id);
                              }}
                              title="Delete page"
                              className="cursor-pointer rounded p-1 text-slate-500 hover:bg-white hover:text-rose-600"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>

                        <div className="flex h-28 items-center justify-center overflow-hidden rounded-lg border border-slate-200 bg-white">
                          <img
                            src={p.previewDataUrl}
                            alt={p.name}
                            style={transformStyle(p)}
                            className="max-h-full max-w-full object-contain"
                          />
                        </div>
                        <p className="mt-1 truncate text-[10px] text-slate-500">
                          {p.name}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </aside>

        {/* CENTER CANVAS PREVIEW */}
        <main className="relative flex min-w-0 flex-1 flex-col bg-slate-100">
          {/* Quick Edit Toolbar */}
          {selectedPage && (
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-slate-200 bg-white/90 px-4 backdrop-blur">
              <div className="flex items-center gap-1">
                <button
                  onClick={() => rotatePage(selectedPage.id, -90)}
                  title="Rotate Left 90°"
                  className="cursor-pointer rounded-md p-1.5 text-slate-600 transition hover:bg-slate-100"
                >
                  <RotateCcw className="h-4 w-4" />
                </button>
                <button
                  onClick={() => rotatePage(selectedPage.id, 90)}
                  title="Rotate Right 90°"
                  className="cursor-pointer rounded-md p-1.5 text-slate-600 transition hover:bg-slate-100"
                >
                  <RotateCw className="h-4 w-4" />
                </button>
                <div className="mx-1 h-4 w-px bg-slate-200" />
                <button
                  onClick={() => flipPage(selectedPage.id, 'h')}
                  title="Flip Horizontal"
                  className={`cursor-pointer rounded-md p-1.5 transition ${
                    selectedPage.flipH
                      ? 'bg-indigo-100 text-indigo-700'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  <FlipHorizontal2 className="h-4 w-4" />
                </button>
                <button
                  onClick={() => flipPage(selectedPage.id, 'v')}
                  title="Flip Vertical"
                  className={`cursor-pointer rounded-md p-1.5 transition ${
                    selectedPage.flipV
                      ? 'bg-indigo-100 text-indigo-700'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  <FlipVertical2 className="h-4 w-4" />
                </button>
                <div className="mx-1 h-4 w-px bg-slate-200" />
                <button
                  onClick={() => duplicatePage(selectedPage.id)}
                  title="Duplicate Page"
                  className="cursor-pointer rounded-md p-1.5 text-slate-600 transition hover:bg-slate-100"
                >
                  <Copy className="h-4 w-4" />
                </button>
                <button
                  onClick={() => deletePage(selectedPage.id)}
                  title="Delete Page"
                  className="cursor-pointer rounded-md p-1.5 text-rose-600 transition hover:bg-rose-50"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>

              {/* Navigation & Zoom */}
              <div className="flex items-center gap-2 text-xs text-slate-600">
                <button
                  disabled={selectedIndex <= 0}
                  onClick={() => setSelectedId(pages[selectedIndex - 1].id)}
                  className="cursor-pointer rounded p-1 hover:bg-slate-100 disabled:opacity-35"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <span className="font-medium">
                  Page {selectedIndex + 1} / {pages.length}
                </span>
                <button
                  disabled={selectedIndex >= pages.length - 1}
                  onClick={() => setSelectedId(pages[selectedIndex + 1].id)}
                  className="cursor-pointer rounded p-1 hover:bg-slate-100 disabled:opacity-35"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
                <div className="mx-1 h-4 w-px bg-slate-200" />
                <button
                  onClick={() => setZoom((z) => Math.max(40, z - 15))}
                  className="cursor-pointer rounded p-1 hover:bg-slate-100"
                >
                  <ZoomOut className="h-4 w-4" />
                </button>
                <span className="w-10 text-center font-medium">{zoom}%</span>
                <button
                  onClick={() => setZoom((z) => Math.min(220, z + 15))}
                  className="cursor-pointer rounded p-1 hover:bg-slate-100"
                >
                  <ZoomIn className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {/* Preview Area / Empty State */}
          <div className="flex flex-1 items-center justify-center overflow-auto p-6">
            {!selectedPage ? (
              <div
                onClick={() => fileInputRef.current?.click()}
                className="flex max-w-lg cursor-pointer flex-col items-center rounded-2xl border-2 border-dashed border-slate-300 bg-white p-10 text-center shadow-sm transition hover:border-indigo-400 hover:bg-indigo-50/30"
              >
                <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
                  <Upload className="h-8 w-8" />
                </div>
                <h2 className="text-lg font-bold text-slate-900">
                  Drop your PDFs, Photos, or DOCX files
                </h2>
                <p className="mt-1.5 text-sm text-slate-500">
                  Upload as many files as you need at once — everything runs
                  locally in your browser with no server upload limit.
                </p>
                <div className="mt-5 flex flex-wrap justify-center gap-2 text-xs font-medium text-slate-600">
                  <span className="rounded-full bg-slate-100 px-3 py-1">PDF Merge & Edit</span>
                  <span className="rounded-full bg-slate-100 px-3 py-1">Handwritten Filter</span>
                  <span className="rounded-full bg-slate-100 px-3 py-1">Rotate & Flip</span>
                  <span className="rounded-full bg-slate-100 px-3 py-1">DOCX ↔ PDF</span>
                </div>
              </div>
            ) : (
              <div
                className="rounded-lg bg-white shadow-xl ring-1 ring-slate-200 transition-all"
                style={{ width: `${Math.round((zoom / 100) * 580)}px`, maxWidth: 'none' }}
              >
                <img
                  src={selectedPage.previewDataUrl}
                  alt={selectedPage.name}
                  style={transformStyle(selectedPage)}
                  className="block w-full rounded-lg"
                />
              </div>
            )}
          </div>

          {/* Drag-over overlay */}
          {isDragOver && (
            <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-indigo-600/10 backdrop-blur-[1px]">
              <div className="rounded-2xl border-2 border-dashed border-indigo-600 bg-white px-8 py-6 text-center shadow-lg">
                <Upload className="mx-auto mb-2 h-8 w-8 text-indigo-600" />
                <p className="text-sm font-semibold text-indigo-900">
                  Release to add files to your document
                </p>
              </div>
            </div>
          )}
        </main>

        {/* RIGHT SIDEBAR: Filter & Export Studio */}
        <aside className="flex w-72 shrink-0 flex-col border-l border-slate-200 bg-white">
          <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
            <Sparkles className="h-4 w-4 text-indigo-600" />
            <h2 className="text-xs font-bold uppercase tracking-wide text-slate-700">
              Handwritten Filter Studio
            </h2>
          </div>

          <div className="flex-1 space-y-5 overflow-y-auto p-4">
            {/* Presets */}
            <div>
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                Filter Presets
              </p>
              <div className="grid grid-cols-2 gap-2">
                {FILTER_PRESETS.map((preset) => {
                  const active = draftFilter.preset === preset.id;
                  return (
                    <button
                      key={preset.id}
                      onClick={() => handleSelectPreset(preset.id)}
                      className={`cursor-pointer rounded-xl border p-2.5 text-left transition ${
                        active
                          ? 'border-indigo-500 bg-indigo-50 text-indigo-800 shadow-xs'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                      }`}
                    >
                      <div className="text-xs font-semibold">{preset.label}</div>
                      <div className="mt-0.5 text-[10px] leading-tight opacity-75">
                        {preset.description}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Sliders */}
            <div className="space-y-3 border-t border-slate-100 pt-4">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                <SlidersHorizontal className="h-3.5 w-3.5" />
                Fine-Tune
              </div>

              <label className="block">
                <div className="mb-1 flex justify-between text-xs text-slate-600">
                  <span>Brightness</span>
                  <span className="font-medium">{draftFilter.brightness}</span>
                </div>
                <input
                  type="range"
                  min={-100}
                  max={100}
                  value={draftFilter.brightness}
                  onChange={(e) =>
                    setDraftFilter((f) => ({ ...f, brightness: Number(e.target.value) }))
                  }
                  className="w-full accent-indigo-600"
                />
              </label>

              <label className="block">
                <div className="mb-1 flex justify-between text-xs text-slate-600">
                  <span>Contrast</span>
                  <span className="font-medium">{draftFilter.contrast}</span>
                </div>
                <input
                  type="range"
                  min={-100}
                  max={100}
                  value={draftFilter.contrast}
                  onChange={(e) =>
                    setDraftFilter((f) => ({ ...f, contrast: Number(e.target.value) }))
                  }
                  className="w-full accent-indigo-600"
                />
              </label>

              <label className="block">
                <div className="mb-1 flex justify-between text-xs text-slate-600">
                  <span>Sharpness</span>
                  <span className="font-medium">{draftFilter.sharpness}</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={draftFilter.sharpness}
                  onChange={(e) =>
                    setDraftFilter((f) => ({ ...f, sharpness: Number(e.target.value) }))
                  }
                  className="w-full accent-indigo-600"
                />
              </label>

              {draftFilter.preset === 'bw' && (
                <label className="block">
                  <div className="mb-1 flex justify-between text-xs text-slate-600">
                    <span>B&amp;W Threshold</span>
                    <span className="font-medium">{draftFilter.threshold}</span>
                  </div>
                  <input
                    type="range"
                    min={40}
                    max={230}
                    value={draftFilter.threshold}
                    onChange={(e) =>
                      setDraftFilter((f) => ({ ...f, threshold: Number(e.target.value) }))
                    }
                    className="w-full accent-indigo-600"
                  />
                </label>
              )}
            </div>

            {/* Apply Scope */}
            <div className="space-y-2.5 border-t border-slate-100 pt-4">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                Apply Filter To
              </p>
              <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-1 text-xs font-medium">
                {(['current', 'all', 'range'] as ApplyScope[]).map((scope) => (
                  <button
                    key={scope}
                    onClick={() => setApplyScope(scope)}
                    className={`cursor-pointer rounded-md py-1 capitalize transition ${
                      applyScope === scope
                        ? 'bg-white text-indigo-700 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {scope}
                  </button>
                ))}
              </div>

              {applyScope === 'range' && (
                <input
                  type="text"
                  value={rangeText}
                  onChange={(e) => setRangeText(e.target.value)}
                  placeholder="e.g. 1-3, 5, 8"
                  className="w-full rounded-lg border border-slate-200 px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                />
              )}

              <div className="flex gap-2 pt-1">
                <button
                  disabled={pages.length === 0 || isBusy}
                  onClick={() => handleApplyFilter()}
                  className="flex-1 cursor-pointer rounded-lg bg-indigo-600 py-2 text-xs font-semibold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Apply Filter
                </button>
                <button
                  disabled={pages.length === 0 || isBusy}
                  onClick={() => {
                    const reset = { ...DEFAULT_FILTER };
                    setDraftFilter(reset);
                    handleApplyFilter(reset);
                  }}
                  className="cursor-pointer rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 transition hover:bg-slate-50 disabled:opacity-45"
                >
                  Reset
                </button>
              </div>
            </div>

            {/* Export Settings */}
            <div className="space-y-3 border-t border-slate-100 pt-4">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                Export Settings
              </p>
              <label className="block">
                <span className="mb-1 block text-xs text-slate-600">File Name</span>
                <input
                  type="text"
                  value={fileName}
                  onChange={(e) => setFileName(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                />
              </label>
              <label className="block">
                <div className="mb-1 flex justify-between text-xs text-slate-600">
                  <span>PDF Quality</span>
                  <span className="font-medium">{Math.round(exportQuality * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0.5}
                  max={0.98}
                  step={0.02}
                  value={exportQuality}
                  onChange={(e) => setExportQuality(Number(e.target.value))}
                  className="w-full accent-indigo-600"
                />
              </label>
            </div>
          </div>
        </aside>
      </div>

      {/* Busy Overlay */}
      {isBusy && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-[2px]">
          <div className="flex items-center gap-3 rounded-xl bg-white px-5 py-4 shadow-xl">
            <Loader2 className="h-5 w-5 animate-spin text-indigo-600" />
            <span className="text-sm font-medium text-slate-800">{busyMessage}</span>
          </div>
        </div>
      )}

      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-full bg-slate-900 px-4 py-2 text-xs font-medium text-white shadow-lg">
          {toast}
        </div>
      )}
    </div>
  );
}
