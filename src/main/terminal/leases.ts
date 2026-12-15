import { randomBytes } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { DesktopError } from "../ipc"
import type { Proof } from "./guardian"

const uuid = z.uuid().lowercase()
const owner = z.strictObject({
  workspaceId: uuid,
  terminalId: uuid,
  generation: uuid,
  shellId: z.string().regex(/^(?:powershell|cmd|git-bash|wsl:[a-zA-Z0-9][a-zA-Z0-9._-]{0,127})$/),
  jobKey: z.string().regex(/^[a-f0-9]{64}$/),
})
export type Lease = z.infer<typeof owner> & { proof?: Proof }

const pid = z.int().positive().max(0xffffffff)
const time = z
  .string()
  .refine((text) => /^[1-9]\d{0,19}$/.test(text) && BigInt(text) <= 0xffffffffffffffffn, {
    abort: true,
  })
const image = z.string().refine((text) => {
  const parts = /^(0|[1-9]\d{0,9}):([1-9]\d{0,19})$/.exec(text)
  return parts?.[2] && Number(parts[1]) <= 0xffffffff && BigInt(parts[2]) <= 0xffffffffffffffffn
})
const evidence = z
  .strictObject({
    utilityPid: pid,
    utilityTime: time,
    utilityImage: image,
    helperPid: pid,
    helperTime: time,
    helperImage: image,
  })
  .refine(
    (data) =>
      data.utilityPid !== data.helperPid && BigInt(data.utilityTime) <= BigInt(data.helperTime),
  )

const match = `WHERE terminalId = $terminalId AND workspaceId = $workspaceId
  AND generation = $generation AND shellId = $shellId AND jobKey = $jobKey`

export class Leases {
  constructor(private readonly db: DatabaseSync) {}

  open(workspaceId: string, terminalId: string, generation: string, shellId: string): Lease {
    const jobKey = randomBytes(32).toString("hex")
    const lease = { workspaceId, terminalId, generation, shellId, jobKey }
    if (!owner.safeParse(lease).success) throw new DesktopError("invalid")
    const result = this.db
      .prepare(`INSERT INTO terminalLeases(workspaceId, terminalId, generation, shellId, jobKey, state)
        VALUES($workspaceId, $terminalId, $generation, $shellId, $jobKey, 'opening')
        ON CONFLICT(terminalId) DO NOTHING`)
      .run(lease)
    if (!result.changes) throw new DesktopError("stale")
    return lease
  }

  bind(lease: Lease, proof: Proof): Lease {
    if (!owner.safeParse(lease).success) throw new DesktopError("stale")
    const parsed = evidence.safeParse(proof)
    if (!parsed.success) throw new DesktopError("invalid")
    const result = this.db
      .prepare(`UPDATE terminalLeases SET state = 'bound', proof = $proof
        ${match} AND state = 'opening' AND proof IS NULL`)
      .run({ ...lease, proof: JSON.stringify(parsed.data) })
    if (!result.changes) throw new DesktopError("stale")
    return { ...lease, proof: parsed.data }
  }

  pending(): Lease[] {
    return this.db
      .prepare("SELECT * FROM terminalLeases ORDER BY rowid")
      .all()
      .map(({ state, proof, ...lease }) => {
        const parsed = owner.safeParse(lease)
        if (!parsed.success) throw new DesktopError("io")
        if (state === "opening" && proof === null) return parsed.data
        if (state !== "bound" || typeof proof !== "string") throw new DesktopError("io")
        const bound = evidence.safeParse(JSON.parse(proof))
        if (!bound.success || JSON.stringify(bound.data) !== proof) throw new DesktopError("io")
        return { ...parsed.data, proof: bound.data }
      })
  }

  clear(lease: Lease): void {
    const { proof, ...identity } = lease
    if (!owner.safeParse(identity).success) throw new DesktopError("stale")
    const result = this.db
      .prepare(`DELETE FROM terminalLeases ${match} AND state = $state AND proof IS $proof`)
      .run({
        ...identity,
        state: proof === undefined ? "opening" : "bound",
        proof: proof === undefined ? null : JSON.stringify(evidence.parse(proof)),
      })
    if (!result.changes) throw new DesktopError("stale")
  }
}
