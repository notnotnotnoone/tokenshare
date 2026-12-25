import type { Backend, BackendOptions } from "./host";

export async function startBackend(_options: BackendOptions): Promise<Backend> {
  throw new Error("The backend is not written yet.");
}
