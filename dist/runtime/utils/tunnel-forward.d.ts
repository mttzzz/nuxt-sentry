export interface TunnelUser {
    id?: string;
    email?: string;
    name?: string | null;
}
export interface TunnelForwardInput {
    ingestUrl: string;
    ip: string;
    user?: TunnelUser;
    fetchImpl?: typeof fetch;
}
export interface TunnelForwardResult {
    status: number;
    tunnelError?: true;
}
export declare function forwardEnvelope(rawBody: Buffer, input: TunnelForwardInput): Promise<TunnelForwardResult>;
