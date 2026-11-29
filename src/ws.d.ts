declare module 'ws' {
  import { EventEmitter } from 'events';
  import { AddressInfo } from 'net';
  import { IncomingMessage } from 'http';

  export class WebSocket extends EventEmitter {
    static CONNECTING: number;
    static OPEN: number;
    static CLOSING: number;
    static CLOSED: number;
    readyState: number;
    url: string;
    protocol: string;

    constructor(address: string, options?: any);
    send(data: string | Buffer | ArrayBufferView): void;
    close(code?: number, data?: string | Buffer): void;
    terminate(): void;
    on(event: 'open' | 'message' | 'error' | 'close', listener: (...args: any[]) => void): this;
    on(event: string, listener: (...args: any[]) => void): this;
  }

  export class Server extends EventEmitter {
    constructor(options: { port: number }, callback?: () => void);
    close(callback?: (err?: Error) => void): void;
    on(event: 'connection' | 'error', listener: (...args: any[]) => void): this;
    on(event: string, listener: (...args: any[]) => void): this;
  }

  export default WebSocket;
}
