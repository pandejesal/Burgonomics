import { describe, expect, it } from "vitest";
import {
  BlockedConfigurationError,
  allocatePetpoojaTax,
  taxAmountToPaise,
} from "../src/modules/petpooja/taxAmounts";

function sumAllocatedPaise(parts: number[]): number {
  return parts.reduce((sum, part) => sum + taxAmountToPaise(part), 0);
}

describe("allocatePetpoojaTax exact decimal-to-paise conversion", () => {
  it("rounds IEEE-754 half-paisa drift cases half-up instead of dropping a paisa", () => {
    // Previously Math.round(amount * 100) returned 100, 14, 125, 3585 for these.
    expect(allocatePetpoojaTax(1.005, [1])).toEqual([1.01]);
    expect(allocatePetpoojaTax(0.145, [1])).toEqual([0.15]);
    expect(allocatePetpoojaTax(1.255, [1])).toEqual([1.26]);
    expect(allocatePetpoojaTax(35.855, [1])).toEqual([35.86]);

    // Exact decimal cases that were already rounded half-up remain exact.
    expect(allocatePetpoojaTax(0.005, [1])).toEqual([0.01]);
    expect(allocatePetpoojaTax(1.335, [1])).toEqual([1.34]);
    expect(allocatePetpoojaTax(3.355, [1])).toEqual([3.36]);
    expect(allocatePetpoojaTax(1.004, [1])).toEqual([1]);
  });

  it("reconciles largest-remainder splits against exact input paise", () => {
    expect(allocatePetpoojaTax(1.005, [1, 1])).toEqual([0.51, 0.5]);
    expect(sumAllocatedPaise(allocatePetpoojaTax(1.005, [1, 1]))).toBe(101);

    expect(allocatePetpoojaTax(35.855, [1, 1])).toEqual([17.93, 17.93]);
    expect(sumAllocatedPaise(allocatePetpoojaTax(35.855, [1, 1]))).toBe(3586);

    expect(allocatePetpoojaTax(3.355, [1, 1])).toEqual([1.68, 1.68]);
    expect(sumAllocatedPaise(allocatePetpoojaTax(3.355, [1, 1]))).toBe(336);

    const oddWeights = [3, 7, 11];
    for (const amount of [0.005, 0.145, 1.005, 1.255, 1.335, 3.355, 35.855]) {
      const expectedPaise = taxAmountToPaise(amount);
      const parts = allocatePetpoojaTax(amount, oddWeights);
      expect(sumAllocatedPaise(parts)).toBe(expectedPaise);
    }
  });

  it("matches taxAmountToPaise across half-paisa decimals and keeps 2dp/integer behavior unchanged", () => {
    for (let paise = 0; paise <= 200; paise++) {
      const rupees = Math.floor(paise / 100);
      const rem = String(paise % 100).padStart(2, "0");
      const halfPaisa = Number(`${rupees}.${rem}5`);
      const parts = allocatePetpoojaTax(halfPaisa, [2, 3, 5]);
      expect(sumAllocatedPaise(parts)).toBe(taxAmountToPaise(halfPaisa));
      expect(sumAllocatedPaise(parts)).toBe(paise + 1);
    }

    expect(allocatePetpoojaTax(0, [1, 2])).toEqual([0, 0]);
    expect(allocatePetpoojaTax(-0, [1, 2])).toEqual([0, 0]);
    expect(allocatePetpoojaTax(1e-7, [1, 2])).toEqual([0, 0]);
    expect(allocatePetpoojaTax(5, [1, 4])).toEqual([1, 4]);
    expect(allocatePetpoojaTax(13.95, [2.5, 2.5])).toEqual([6.98, 6.97]);
    expect(allocatePetpoojaTax(19.99, [1, 1])).toEqual([10, 9.99]);
    expect(allocatePetpoojaTax(1.14, [1])).toEqual([1.14]);
  });

  it("accepts the largest safe-integer paise amount and rejects unsafe/invalid inputs", () => {
    const maxSafeAmount = Number.MAX_SAFE_INTEGER / 100;
    expect(allocatePetpoojaTax(maxSafeAmount, [1])).toEqual([maxSafeAmount]);

    const invalidAmounts: unknown[] = [
      -1,
      -0.01,
      NaN,
      Infinity,
      -Infinity,
      1e20,
      Number.MAX_SAFE_INTEGER,
      "1.005",
      null,
      undefined,
    ];
    for (const amount of invalidAmounts) {
      expect(() => allocatePetpoojaTax(amount as number, [1])).toThrow(BlockedConfigurationError);
      expect(() => allocatePetpoojaTax(amount as number, [1])).toThrow("Invalid Petpooja tax allocation input");
    }

    expect(() => allocatePetpoojaTax(1.005, [])).toThrow(BlockedConfigurationError);
    expect(() => allocatePetpoojaTax(1.005, [0, 0])).toThrow(BlockedConfigurationError);
    expect(() => allocatePetpoojaTax(1.005, [-1, 2])).toThrow(BlockedConfigurationError);
    expect(() => allocatePetpoojaTax(1.005, [NaN])).toThrow(BlockedConfigurationError);
  });
});
