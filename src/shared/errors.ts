export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const invariant: (
  condition: unknown,
  status: number,
  code: string,
  message: string,
) => asserts condition = (condition, status, code, message) => {
  if (!condition) {
    throw new AppError(status, code, message);
  }
};

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : 'Unknown error';
