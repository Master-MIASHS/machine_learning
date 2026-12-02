import { describe, expect, it } from 'vitest';
import {
	conformalAnalysis,
	cubicFeature,
	cubicSmoothness,
	defaultLearningRate,
	generateSineData,
	gdStep,
	localCoverage,
	mse,
	mseGradient,
	normalizeSine,
	oracleHalfWidth,
	predict,
	type ModelFamily
} from './conformal-model-quality';
import { solveLinearSystem } from './util';

const TRUE_SINE = [1, 0, 0];
const FLAT_LINE = [0, 0, 0]; // a = 0: maximal bias
const WRONG_PHASE = [1, Math.PI / 2, 0]; // f̂(x) = cos(x)

describe('generateSineData', () => {
	it('produces splits of the requested sizes inside the domain', () => {
		const d = generateSineData({ nTrain: 10, nCal: 20, nTest: 30, sigma: 0.3, seed: 1 });
		expect(d.train.x).toHaveLength(10);
		expect(d.cal.y).toHaveLength(20);
		expect(d.test.x).toHaveLength(30);
		for (const x of [...d.train.x, ...d.cal.x, ...d.test.x]) {
			expect(x).toBeGreaterThanOrEqual(0);
			expect(x).toBeLessThanOrEqual(2 * Math.PI);
		}
	});

	it('is deterministic for a given seed and differs across seeds', () => {
		const o = { nTrain: 5, nCal: 5, nTest: 5, sigma: 0.3 };
		expect(generateSineData({ ...o, seed: 7 })).toEqual(generateSineData({ ...o, seed: 7 }));
		expect(generateSineData({ ...o, seed: 7 }).cal.y).not.toEqual(
			generateSineData({ ...o, seed: 8 }).cal.y
		);
	});

	it('has noise variance ≈ σ² around sin(x)', () => {
		const d = generateSineData({ nTrain: 1, nCal: 20000, nTest: 1, sigma: 0.5, seed: 3 });
		expect(mse('sine', TRUE_SINE, d.cal.x, d.cal.y)).toBeCloseTo(0.25, 1);
	});

	it('validates inputs', () => {
		const o = { nTrain: 5, nCal: 5, nTest: 5, sigma: 0.3, seed: 1 };
		expect(() => generateSineData({ ...o, sigma: 0 })).toThrow();
		expect(() => generateSineData({ ...o, nCal: 0 })).toThrow();
		expect(() => generateSineData({ ...o, nTrain: 2.5 })).toThrow();
	});
});

describe('model families', () => {
	it('sine with θ = (1, 0, 0) is sin(x); a = 0 is the constant c', () => {
		for (const x of [0.3, 1.7, 4.2]) {
			expect(predict('sine', TRUE_SINE, x)).toBeCloseTo(Math.sin(x), 12);
			expect(predict('sine', [0, 1.3, 0.4], x)).toBeCloseTo(0.4, 12);
		}
	});

	it('cubic evaluates the polynomial in u = x/π − 1', () => {
		expect(cubicFeature(0)).toBe(-1);
		expect(cubicFeature(Math.PI)).toBe(0);
		const x = 2.1;
		const u = cubicFeature(x);
		expect(predict('cubic', [1, 2, 3, 4], x)).toBeCloseTo(1 + 2 * u + 3 * u * u + 4 * u ** 3, 12);
	});

	it('rejects a parameter vector of the wrong length', () => {
		expect(() => predict('sine', [1, 2], 0)).toThrow();
		expect(() => predict('cubic', [1, 2, 3], 0)).toThrow();
	});

	it('normalizeSine leaves the function unchanged and maps to a ≥ 0, φ ∈ (−π, π]', () => {
		for (const th of [
			[-0.8, 0.4, 0.1],
			[1.2, 7.5, -0.3],
			[-1, -3, 0],
			[0.5, Math.PI, 0]
		]) {
			const n = normalizeSine(th);
			expect(n[0]).toBeGreaterThanOrEqual(0);
			expect(n[1]).toBeGreaterThan(-Math.PI);
			expect(n[1]).toBeLessThanOrEqual(Math.PI + 1e-12);
			for (const x of [0, 1, 2.5, 5]) {
				expect(predict('sine', n, x)).toBeCloseTo(predict('sine', th, x), 10);
			}
		}
	});
});

describe('mseGradient', () => {
	const d = generateSineData({ nTrain: 40, nCal: 1, nTest: 1, sigma: 0.3, seed: 11 });
	const cases: [ModelFamily, number[]][] = [
		['sine', [0.4, 1.1, -0.2]],
		['sine', [1.3, -2.0, 0.5]],
		['cubic', [0.1, -0.5, 0.3, 0.7]]
	];
	it.each(cases)('%s gradient matches central finite differences', (family, theta) => {
		const g = mseGradient(family, theta, d.train.x, d.train.y);
		const h = 1e-6;
		for (let k = 0; k < theta.length; k++) {
			const tp = [...theta];
			const tm = [...theta];
			tp[k] += h;
			tm[k] -= h;
			const fd =
				(mse(family, tp, d.train.x, d.train.y) - mse(family, tm, d.train.x, d.train.y)) / (2 * h);
			expect(g[k]).toBeCloseTo(fd, 5);
		}
	});
});

describe('gradient descent', () => {
	const d = generateSineData({ nTrain: 60, nCal: 1, nTest: 1, sigma: 0.3, seed: 5 });

	it('cubic: MSE decreases at every step with lr = 1/L and converges to least squares', () => {
		const lr = defaultLearningRate('cubic', d.train.x);
		expect(lr).toBeCloseTo(1 / cubicSmoothness(d.train.x), 12);
		let theta = [0, 0, 0, 0];
		let prev = mse('cubic', theta, d.train.x, d.train.y);
		for (let t = 0; t < 20000; t++) {
			theta = gdStep('cubic', theta, d.train.x, d.train.y, lr);
			const cur = mse('cubic', theta, d.train.x, d.train.y);
			expect(cur).toBeLessThanOrEqual(prev + 1e-12);
			prev = cur;
		}
		// Independent reference: normal equations (UᵀU) w = Uᵀy.
		const A = Array.from({ length: 4 }, () => new Array<number>(4).fill(0));
		const b = new Array<number>(4).fill(0);
		d.train.x.forEach((x, i) => {
			const u = cubicFeature(x);
			const p = [1, u, u * u, u ** 3];
			for (let j = 0; j < 4; j++) {
				b[j] += p[j] * d.train.y[i];
				for (let k = 0; k < 4; k++) A[j][k] += p[j] * p[k];
			}
		});
		const wStar = solveLinearSystem(A, b);
		theta.forEach((w, k) => expect(w).toBeCloseTo(wStar[k], 4));
	});

	it('sine: from the flat line, GD reaches the least-squares sinusoid', () => {
		let theta = [0, 0, 0];
		const lr = defaultLearningRate('sine', d.train.x);
		for (let t = 0; t < 3000; t++) theta = gdStep('sine', theta, d.train.x, d.train.y, lr);
		const [a, phi, c] = normalizeSine(theta);
		// Independent reference: a·sin(x+φ) + c = (a cos φ)·sin x + (a sin φ)·cos x + c
		// is linear in (sin x, cos x, 1) → solve the 3×3 normal equations.
		const A = Array.from({ length: 3 }, () => new Array<number>(3).fill(0));
		const b = new Array<number>(3).fill(0);
		d.train.x.forEach((x, i) => {
			const p = [Math.sin(x), Math.cos(x), 1];
			for (let j = 0; j < 3; j++) {
				b[j] += p[j] * d.train.y[i];
				for (let k = 0; k < 3; k++) A[j][k] += p[j] * p[k];
			}
		});
		const [s, co, cc] = solveLinearSystem(A, b);
		expect(a).toBeCloseTo(Math.hypot(s, co), 6);
		expect(phi).toBeCloseTo(Math.atan2(co, s), 6);
		expect(c).toBeCloseTo(cc, 6);
		// …and that optimum is close to the true sin(x).
		expect(Math.abs(a - 1)).toBeLessThan(0.2);
		expect(Math.abs(phi)).toBeLessThan(0.1);
	});

	it('rejects a non-positive step', () => {
		expect(() => gdStep('sine', TRUE_SINE, d.train.x, d.train.y, 0)).toThrow();
	});
});

describe('conformalAnalysis — validity does not depend on the model', () => {
	const alpha = 0.1;
	const nCal = 50;
	const models: [string, ModelFamily, number[]][] = [
		['true model', 'sine', TRUE_SINE],
		['flat line (a = 0)', 'sine', FLAT_LINE],
		['wrong phase (φ = π/2)', 'sine', WRONG_PHASE],
		['bad cubic', 'cubic', [0.5, -1, 0, 2]]
	];
	it.each(models)(
		'%s: mean test coverage over 300 seeds ∈ [1−α, 1−α + 1/(n+1)] ± tolerance',
		(_, family, theta) => {
			let sum = 0;
			const R = 300;
			for (let s = 0; s < R; s++) {
				const d = generateSineData({ nTrain: 1, nCal, nTest: 200, sigma: 0.3, seed: 1000 + s });
				sum += conformalAnalysis(family, theta, d, alpha).testCoverage;
			}
			const mean = sum / R;
			// Théorème 6.1 lower bound (course_sources/typst/set_valued.typ); the
			// upper bound 1−α + 1/(n+1) holds for continuous scores (standard
			// split-conformal result, Lei et al. 2018) and is only a sanity check.
			expect(mean).toBeGreaterThanOrEqual(1 - alpha - 0.01);
			expect(mean).toBeLessThanOrEqual(1 - alpha + 1 / (nCal + 1) + 0.01);
		}
	);
});

describe('conformalAnalysis — efficiency depends on the model', () => {
	const alpha = 0.1;
	const sigma = 0.3;
	const d = generateSineData({ nTrain: 1, nCal: 5000, nTest: 1, sigma, seed: 21 });

	it('the true model reaches the oracle half-width σ·Φ⁻¹(1−α/2)', () => {
		const { qHat } = conformalAnalysis('sine', TRUE_SINE, d, alpha);
		const oracle = oracleHalfWidth(sigma, alpha);
		expect(Math.abs(qHat - oracle) / oracle).toBeLessThan(0.04);
	});

	it('a biased or mis-phased model yields a wider interval', () => {
		const good = conformalAnalysis('sine', TRUE_SINE, d, alpha).qHat;
		expect(conformalAnalysis('sine', FLAT_LINE, d, alpha).qHat).toBeGreaterThan(good * 1.5);
		expect(conformalAnalysis('sine', WRONG_PHASE, d, alpha).qHat).toBeGreaterThan(good * 1.5);
	});

	it('q̂ grows as the amplitude moves away from 1 (bias towards a line)', () => {
		let prev = conformalAnalysis('sine', TRUE_SINE, d, alpha).qHat;
		for (const a of [0.75, 0.5, 0.25, 0]) {
			const q = conformalAnalysis('sine', [a, 0, 0], d, alpha).qHat;
			expect(q).toBeGreaterThan(prev);
			prev = q;
		}
	});

	it('returns q̂ = +∞ when ⌈(n+1)(1−α)⌉ > n', () => {
		const small = generateSineData({ nTrain: 1, nCal: 5, nTest: 3, sigma, seed: 2 });
		const r = conformalAnalysis('sine', TRUE_SINE, small, 0.1);
		expect(r.qHat).toBe(Infinity);
		expect(r.testCoverage).toBe(1);
	});

	it('validates α', () => {
		expect(() => conformalAnalysis('sine', TRUE_SINE, d, 0)).toThrow();
		expect(() => conformalAnalysis('sine', TRUE_SINE, d, 1)).toThrow();
		expect(() => oracleHalfWidth(0, 0.1)).toThrow();
	});
});

describe('localCoverage', () => {
	const sigma = 0.3;
	const alpha = 0.1;
	it('equals exactly 1 − α for the oracle interval', () => {
		const q = oracleHalfWidth(sigma, alpha);
		for (const x0 of [0.5, 2, 4]) {
			expect(localCoverage(Math.sin(x0), q, x0, sigma)).toBeCloseTo(1 - alpha, 6);
		}
	});

	it('drops when the interval is mis-centred, even with the same width', () => {
		const q = oracleHalfWidth(sigma, alpha);
		const x0 = Math.PI / 2;
		const centred = localCoverage(Math.sin(x0), q, x0, sigma);
		const shifted = localCoverage(Math.sin(x0) - 1, q, x0, sigma);
		expect(shifted).toBeLessThan(centred);
		expect(shifted).toBeLessThan(0.1);
	});

	it('is 1 for an infinite interval and validates inputs', () => {
		expect(localCoverage(0, Infinity, 1, sigma)).toBe(1);
		expect(() => localCoverage(0, -1, 1, sigma)).toThrow();
		expect(() => localCoverage(0, 1, 1, 0)).toThrow();
	});
});
