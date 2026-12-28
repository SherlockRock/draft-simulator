import { io, Socket } from "socket.io-client";

export type ConnectionStatus = "connecting" | "connected" | "disconnected" | "error";

export type ConnectionInfo = {
    status: ConnectionStatus;
    reconnectAttempts: number;
};

export type SocketContextValue = {
    socket: () => Socket | undefined;
    connectionStatus: () => ConnectionStatus;
    connectionInfo: () => ConnectionInfo;
    reconnect: () => void;
    justReconnected: () => boolean;
    clearReconnected: () => void;
};

// Never give up: a flaky network or a server deploy can outlast a few
// attempts. Backoff grows 1 s -> 10 s with the default 0.5 jitter, so a
// restart does not get every client reconnecting in the same instant.
const socketOptions = {
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10000
};

const socketUrl = import.meta.env.VITE_API_URL;

export const createAnonymousSocket = () => io(socketUrl, socketOptions);
export const createAuthenticatedSocket = () =>
    io(socketUrl, { ...socketOptions, withCredentials: true });
