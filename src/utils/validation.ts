import type {ActionItem, AudienceType, ChecklistFilter} from '../types/notice';

export interface UploadDraftInput {
  title: string;
  audience: AudienceType | '';
  notes: string;
}

export interface UploadDraftErrors {
  title?: string;
  audience?: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: UploadDraftErrors;
}

export function validateUploadDraft(input: UploadDraftInput): ValidationResult {
  const errors: UploadDraftErrors = {};
  const trimmedTitle = input.title.trim();

  if (!trimmedTitle) {
    errors.title = 'Enter a notice title so you can identify it later.';
  } else if (trimmedTitle.length < 3) {
    errors.title = 'Notice title must be at least 3 characters long.';
  }

  if (!input.audience) {
    errors.audience = 'Select who this notice applies to.';
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
  };
}

export function filterChecklistItems(
  items: readonly ActionItem[],
  filter: ChecklistFilter,
): ActionItem[] {
  if (filter === 'upcoming') {
    return items.filter((item) => !item.completed);
  }
  if (filter === 'completed') {
    return items.filter((item) => item.completed);
  }
  return [...items];
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(1)} KB`;
  }
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}
