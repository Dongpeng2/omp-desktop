import { z } from "zod"
import { type Catalog, catalogSchema } from "../../shared/catalog"
import { type Rpc, RpcError } from "./rpc"

// RPC는 모델의 주소·헤더 등도 반환한다. IPC에서 허용한 표시 필드만 남긴다.
const logins = z.object({
  providers: z.array(z.object(catalogSchema.shape.providers.element.shape)),
})
const candidates = z.object({ models: z.array(z.object(catalogSchema.shape.models.element.shape)) })

export async function readModels(rpc: Pick<Rpc, "request">) {
  const available = candidates.safeParse(await rpc.request("get_available_models"))
  if (!available.success) throw new RpcError("unsupported")
  return available.data.models
}

export async function readCatalog(rpc: Rpc): Promise<Catalog> {
  const login = logins.safeParse(await rpc.request("get_login_providers"))
  if (!login.success) throw new RpcError("unsupported")
  return { providers: login.data.providers, models: await readModels(rpc) }
}
