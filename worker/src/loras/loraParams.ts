export interface ActiveLoraParams {
  loraIds: string[];
  loraStrengths: number[];
  omittedCount: number;
}

/**
 * Keep LoRA IDs and strengths aligned while removing sliders that are off.
 * Missing strengths retain the worker's existing default of 1.
 */
export function activeLoraParams(
  loraIds: string[] | undefined,
  loraStrengths: number[] | undefined,
): ActiveLoraParams {
  const active = (loraIds ?? [])
    .map((loraId, index) => ({
      loraId,
      strength: loraStrengths?.[index] ?? 1,
    }))
    .filter(({ strength }) => strength !== 0);

  return {
    loraIds: active.map(({ loraId }) => loraId),
    loraStrengths: active.map(({ strength }) => strength),
    omittedCount: (loraIds?.length ?? 0) - active.length,
  };
}
