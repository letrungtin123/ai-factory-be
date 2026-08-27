declare module 'http' {
  interface IncomingMessage {
    id?: string;
  }
}

export {};
