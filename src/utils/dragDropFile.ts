export interface DragTypesLike {
  types?: ArrayLike<string> | Iterable<string> | null;
}

export type DroppedFileSelection<T> =
  | {ok: true; file: T}
  | {ok: false; error: string};

export function hasFileDragPayload(
  dataTransfer: DragTypesLike | null | undefined,
): boolean {
  if (!dataTransfer?.types) {
    return false;
  }
  const types = Array.from(dataTransfer.types);
  return types.includes('Files');
}

export function selectSingleDroppedFile<T>(
  files: ArrayLike<T> | null | undefined,
): DroppedFileSelection<T> {
  if (!files || files.length === 0) {
    return {
      ok: false,
      error:
        'No file was detected in the dropped item. Please drop a PDF, JPEG, PNG, or WEBP file.',
    };
  }

  if (files.length > 1) {
    return {
      ok: false,
      error: 'Please drop only one PDF or image file at a time.',
    };
  }

  const file = files[0];
  if (!file) {
    return {
      ok: false,
      error:
        'No file was detected in the dropped item. Please drop a PDF, JPEG, PNG, or WEBP file.',
    };
  }

  return {ok: true, file};
}
