declare global {
  namespace Express {
    interface Request {
      auth?: {
        userId: string;
        email?: string;
        expiresAt: number;
      };
    }
  }
}

export {};
