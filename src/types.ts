export type FilterPreset =
  | 'original'
  | 'magic'
  | 'grayscale'
  | 'bw'
  | 'whiteboard'
  | 'invert';

export interface FilterSettings {
  preset: FilterPreset;
  brightness: number; // -100 to 100
  contrast: number;   // -100 to 100
  sharpness: number;  // 0 to 100
  threshold: number;  // 0 to 255 (used in bw preset)
}

export interface PageItem {
  id: string;
  name: string;
  originalDataUrl: string;
  previewDataUrl: string;
  width: number;
  height: number;
  rotation: number; // 0, 90, 180, 270
  flipH: boolean;
  flipV: boolean;
  filter: FilterSettings;
  extractedText?: string;
  sourceType: 'pdf' | 'image' | 'blank' | 'docx';
}

export type ApplyScope = 'current' | 'all' | 'range';

export const DEFAULT_FILTER: FilterSettings = {
  preset: 'original',
  brightness: 0,
  contrast: 0,
  sharpness: 0,
  threshold: 140,
};

export const FILTER_PRESETS: {
  id: FilterPreset;
  label: string;
  description: string;
  defaults: Partial<FilterSettings>;
}[] = [
  {
    id: 'original',
    label: 'Original',
    description: 'No filter applied',
    defaults: { brightness: 0, contrast: 0, sharpness: 0, threshold: 140 },
  },
  {
    id: 'magic',
    label: 'Magic Enhance',
    description: 'Best for handwritten notes — whitens paper & darkens ink',
    defaults: { brightness: 12, contrast: 38, sharpness: 35, threshold: 140 },
  },
  {
    id: 'grayscale',
    label: 'Grayscale',
    description: 'Clean monochrome with balanced contrast',
    defaults: { brightness: 8, contrast: 20, sharpness: 15, threshold: 140 },
  },
  {
    id: 'bw',
    label: 'Crisp B&W',
    description: 'Sharp black text on pure white background',
    defaults: { brightness: 5, contrast: 30, sharpness: 25, threshold: 150 },
  },
  {
    id: 'whiteboard',
    label: 'Whiteboard',
    description: 'Removes shadows & uneven lighting',
    defaults: { brightness: 20, contrast: 50, sharpness: 40, threshold: 160 },
  },
  {
    id: 'invert',
    label: 'Invert',
    description: 'High-contrast dark mode for reading',
    defaults: { brightness: 0, contrast: 15, sharpness: 0, threshold: 140 },
  },
];
