declare module 'cloudflare:workers' {
  export class DurableObject<TEnv = import('./types').WorkerEnv> {
    protected ctx: import('./types').WorkerDurableObjectState;
    protected env: TEnv;
    constructor(ctx: import('./types').WorkerDurableObjectState, env: TEnv);
  }
}
