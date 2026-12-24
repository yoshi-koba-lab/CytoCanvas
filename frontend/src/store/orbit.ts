/** 単一プロットで、立体の図を見ている向き。書き出しも、同じ向きで描く。 */
import { create } from "zustand";
import { MAX_TIP } from "../render/relief/camera.ts";
import type { Pose } from "../render/relief/camera.ts";

/** はじめの向き。 */
export const START: Pose = { turn: -0.52, tip: 0.9 };

export const useOrbit = create<{ pose: Pose; turnTo: (p: Pose) => void }>((set) => ({
  pose: START,
  turnTo: ({ turn, tip }) => set({ pose: { turn, tip: Math.min(MAX_TIP, Math.max(0, tip)) } }),
}));
