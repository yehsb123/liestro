import { z } from "zod";
import { Identifier, IsoTimestamp } from "@particle/contracts";
import { MAX_IDENTITY_TTL_MS } from "./identity";
import type { Actor } from "./state";

/** What the device called itself. It is shown to its owner and nothing is decided by it. */
export const DeviceName = z.string().trim().min(1).max(60);

/** One device of a person. It holds no credential, and access does not depend on it: the ledger decides that. */
export const DeviceRecord = z
  .object({
    ownerId: Identifier,
    deviceId: Identifier,
    name: DeviceName.optional(),
    pairedAt: IsoTimestamp,
    /** when it was last given a credential */
    renewedAt: IsoTimestamp,
  })
  .strict();
export type DeviceRecord = z.infer<typeof DeviceRecord>;

export interface DeviceStore {
  put(key: string, record: DeviceRecord): Promise<void>;
  get(key: string): Promise<DeviceRecord | undefined>;
  list(): Promise<DeviceRecord[]>;
  delete(key: string): Promise<boolean>;
}

export const deviceKey = (ownerId: string, deviceId: string): string => JSON.stringify([ownerId, deviceId]);

export type DeviceView = Omit<DeviceRecord, "ownerId"> & {
  /** the one that is asking */
  current: boolean;
  /** its last credential ran out, so it can only come back by being added again */
  expired: boolean;
};

/** One person's devices, the one used last at the top. */
export async function devicesOf(store: DeviceStore, actor: Actor, now: string): Promise<DeviceView[]> {
  return (await store.list())
    .filter((d) => d.ownerId === actor.id)
    .sort((a, b) => Date.parse(b.renewedAt) - Date.parse(a.renewedAt))
    .map(({ ownerId: _ownerId, ...device }) => ({
      ...device,
      current: device.deviceId === actor.deviceId,
      expired: Date.parse(now) >= Date.parse(device.renewedAt) + MAX_IDENTITY_TTL_MS,
    }));
}

/** Note that a device was given a credential. A device from before there was a list gets on it here. */
export async function noteDevice(
  store: DeviceStore,
  device: { ownerId: string; deviceId: string; name?: string },
  now: string,
): Promise<void> {
  const key = deviceKey(device.ownerId, device.deviceId);
  const known = await store.get(key);
  await store.put(key, { pairedAt: now, ...known, ...device, renewedAt: now });
}
