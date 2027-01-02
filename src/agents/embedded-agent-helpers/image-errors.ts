const IMAGE_DIMENSION_ERROR_RE =
  /image dimensions exceed max allowed size for many-image requests:\s*(\d+)\s*pixels/i;
const IMAGE_DIMENSION_PATH_RE = /messages\.(\d+)\.content\.(\d+)\.image/i;
const IMAGE_SIZE_ERROR_RE = /image exceeds\s*(\d+(?:\.\d+)?)\s*mb/i;

export function parseImageDimensionError(raw: string): {
  maxDimensionPx?: number;
  messageIndex?: number;
  contentIndex?: number;
} | null {
  if (!/image dimensions exceed max allowed size/i.test(raw)) {
    return null;
  }
  const limitMatch = raw.match(IMAGE_DIMENSION_ERROR_RE);
  const pathMatch = raw.match(IMAGE_DIMENSION_PATH_RE);
  return {
    maxDimensionPx: limitMatch?.[1] ? Number.parseInt(limitMatch[1], 10) : undefined,
    messageIndex: pathMatch?.[1] ? Number.parseInt(pathMatch[1], 10) : undefined,
    contentIndex: pathMatch?.[2] ? Number.parseInt(pathMatch[2], 10) : undefined,
  };
}

export function isImageDimensionErrorMessage(raw: string): boolean {
  return Boolean(parseImageDimensionError(raw));
}

export function parseImageSizeError(raw: string): {
  maxMb?: number;
} | null {
  if (!/image exceeds[\s\S]*mb/i.test(raw)) {
    return null;
  }
  const match = raw.match(IMAGE_SIZE_ERROR_RE);
  return {
    maxMb: match?.[1] ? Number.parseFloat(match[1]) : undefined,
  };
}

export function isImageSizeError(errorMessage?: string): boolean {
  return Boolean(errorMessage && parseImageSizeError(errorMessage));
}

const UNPROCESSABLE_IMAGE_RE = /could not process image|media_processing_failed/i;
const REQUEST_CONTENT_PATH_RE = /messages\.(\d+)\.content\.(\d+)((?:\.content\.\d+)*)/i;

/** A provider refused an image part it could not decode; the path names that part, when given. */
export function parseUnprocessableImageError(raw: string): {
  messageIndex?: number;
  contentPath: number[];
} | null {
  if (!UNPROCESSABLE_IMAGE_RE.test(raw)) {
    return null;
  }
  const match = raw.match(REQUEST_CONTENT_PATH_RE);
  if (!match) {
    return { contentPath: [] };
  }
  const nested = [...(match[3] ?? "").matchAll(/\d+/g)].map((part) => Number.parseInt(part[0], 10));
  return {
    messageIndex: Number.parseInt(match[1]!, 10),
    contentPath: [Number.parseInt(match[2]!, 10), ...nested],
  };
}
