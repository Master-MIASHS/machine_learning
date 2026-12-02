/**
 * Conformal regression with constant-width intervals: validity does not
 * depend on the model, efficiency (width) does.
 *
 * Reference: course_sources/typst/set_valued.typ
 *  - « Intervalles de largeur constante » : score s(x,y) = |y − f̂(x)|,
 *    C(x) = [f̂(x) − q, f̂(x) + q] ;
 *  - Algorithme 6.2 (quantile d'ordre ⌈(n+1)(1−α)⌉/n des scores) and
 *    Théorème 6.1 (P(Y ∈ C(X)) ≥ 1 − α under exchangeability) ;
 *  - « Avantages » : *Model-agnostic*, *Robustesse : marche même si le
 *    modèle de base est mal spécifié* ;
 *  - « Limitations » : *Taille d'ensemble : peut devenir très grande si le
 *    modèle est peu performant* ; *Efficacité marginale : garantie sur la
 *    population moyenne, pas localement*.
 *
 * TOY MODEL (site's own construction, not in the sources): x ~ U[0, 2π],
 * y = sin(x) + ε with homoscedastic ε ~ N(0, σ²). Two model families are
 * fitted by plain gradient descent on the training MSE so that a demo can
 * show the conformal half-width q̂ shrinking continuously as the model
 * improves:
 *  - 'sine'  : f̂(x) = a·sin(x + φ) + c  (a = 0 → horizontal line, maximal
 *              bias; φ ≠ 0 → wrong phase). Optimum ≈ (1, 0, 0).
 *  - 'cubic' : f̂(x) = w0 + w1·u + w2·u² + w3·u³ with u = x/π − 1 ∈ [−1, 1].
 *              The rescaling only improves the conditioning of gradient
 *              descent; the function class is the cubics in x.
 * The quantile itself is never re-implemented: residualQuantile and
 * conditionalCoverageRate come from regression-conformal.ts.
 */

import { combineSeed, mulberry32, symmetricEigenvalues } from './util';
import { gaussianCDF, gaussianQuantile, gaussianSample } from './gaussian';
import { conditionalCoverageRate, residualQuantile } from './regression-conformal';

export type ModelFamily = 'sine' | 'cubic';

export const X_DOMAIN: readonly [number, number] = [0, 2 * Math.PI];

/** Ground-truth regression function of the toy model. */
export function trueFunction(x: number): number {
	return Math.sin(x);
}

// ─── Data ────────────────────────────────────────────

export interface Split {
	x: number[];
	y: number[];
}

export interface SineData {
	train: Split;
	cal: Split;
	test: Split;
	sigma: number;
}

export interface SineDataOptions {
	nTrain: number;
	nCal: number;
	nTest: number;
	sigma: number;
	seed: number;
}

function assertPositiveInt(name: string, n: number): void {
	if (!Number.isInteger(n) || n <= 0)
		throw new Error(`${name} must be a positive integer (got ${n})`);
}

function assertAlpha(alpha: number): void {
	if (!(alpha > 0 && alpha < 1)) throw new Error(`alpha must be in (0, 1) (got ${alpha})`);
}

function sampleSplit(n: number, sigma: number, seed: number): Split {
	const rng = mulberry32(seed);
	const x: number[] = new Array(n);
	const y: number[] = new Array(n);
	const g = { mu: 0, sigma2: sigma * sigma };
	for (let i = 0; i < n; i++) {
		x[i] = X_DOMAIN[0] + (X_DOMAIN[1] - X_DOMAIN[0]) * rng();
		y[i] = trueFunction(x[i]) + gaussianSample(g, rng);
	}
	return { x, y };
}

/**
 * Draw independent train / calibration / test splits of the toy model
 * y = sin(x) + N(0, σ²), x ~ U[0, 2π]. The three splits use decorrelated
 * seeded streams (combineSeed), so train, calibration and test points are
 * i.i.d. — hence exchangeable, the hypothesis of Théorème 6.1
 * (course_sources/typst/set_valued.typ).
 */
export function generateSineData(opts: SineDataOptions): SineData {
	const { nTrain, nCal, nTest, sigma, seed } = opts;
	assertPositiveInt('nTrain', nTrain);
	assertPositiveInt('nCal', nCal);
	assertPositiveInt('nTest', nTest);
	if (!(sigma > 0)) throw new Error(`sigma must be > 0 (got ${sigma})`);
	return {
		train: sampleSplit(nTrain, sigma, combineSeed(seed, 1)),
		cal: sampleSplit(nCal, sigma, combineSeed(seed, 2)),
		test: sampleSplit(nTest, sigma, combineSeed(seed, 3)),
		sigma
	};
}

// ─── Model families ──────────────────────────────────

/** Rescaled abscissa u = x/π − 1 ∈ [−1, 1] used by the cubic family. */
export function cubicFeature(x: number): number {
	return x / Math.PI - 1;
}

/** Number of parameters of each family. */
export function paramCount(family: ModelFamily): number {
	return family === 'sine' ? 3 : 4;
}

/**
 * Evaluate f̂_θ(x).
 *  - sine  : θ = [a, φ, c],        f̂(x) = a·sin(x + φ) + c
 *  - cubic : θ = [w0, w1, w2, w3], f̂(x) = Σ_k w_k u^k, u = x/π − 1
 */
export function predict(family: ModelFamily, theta: readonly number[], x: number): number {
	if (theta.length !== paramCount(family)) {
		throw new Error(
			`predict: ${family} expects ${paramCount(family)} parameters (got ${theta.length})`
		);
	}
	if (family === 'sine') {
		const [a, phi, c] = theta;
		return a * Math.sin(x + phi) + c;
	}
	const u = cubicFeature(x);
	return theta[0] + u * (theta[1] + u * (theta[2] + u * theta[3]));
}

/** Mean squared error (1/n) Σ (f̂_θ(x_i) − y_i)². */
export function mse(
	family: ModelFamily,
	theta: readonly number[],
	xs: number[],
	ys: number[]
): number {
	const n = xs.length;
	if (n === 0 || ys.length !== n)
		throw new Error('mse: xs and ys must be non-empty and of equal length');
	let s = 0;
	for (let i = 0; i < n; i++) {
		const r = predict(family, theta, xs[i]) - ys[i];
		s += r * r;
	}
	return s / n;
}

/**
 * Analytic gradient of the MSE with respect to θ.
 *  - sine  : ∂/∂a = (2/n) Σ r sin(x+φ), ∂/∂φ = (2/n) Σ r a cos(x+φ), ∂/∂c = (2/n) Σ r
 *  - cubic : ∂/∂w_k = (2/n) Σ r u^k
 * with r_i = f̂_θ(x_i) − y_i.
 */
export function mseGradient(
	family: ModelFamily,
	theta: readonly number[],
	xs: number[],
	ys: number[]
): number[] {
	const n = xs.length;
	if (n === 0 || ys.length !== n) {
		throw new Error('mseGradient: xs and ys must be non-empty and of equal length');
	}
	const g = new Array<number>(paramCount(family)).fill(0);
	for (let i = 0; i < n; i++) {
		const r = predict(family, theta, xs[i]) - ys[i];
		if (family === 'sine') {
			const [a, phi] = theta;
			g[0] += r * Math.sin(xs[i] + phi);
			g[1] += r * a * Math.cos(xs[i] + phi);
			g[2] += r;
		} else {
			const u = cubicFeature(xs[i]);
			let p = 1;
			for (let k = 0; k < 4; k++) {
				g[k] += r * p;
				p *= u;
			}
		}
	}
	return g.map((v) => (2 * v) / n);
}

/** One gradient-descent step θ ← θ − lr·∇MSE(θ). */
export function gdStep(
	family: ModelFamily,
	theta: readonly number[],
	xs: number[],
	ys: number[],
	lr: number
): number[] {
	if (!(lr > 0)) throw new Error(`gdStep: lr must be > 0 (got ${lr})`);
	const g = mseGradient(family, theta, xs, ys);
	return theta.map((t, k) => t - lr * g[k]);
}

/**
 * Smoothness constant of the cubic least-squares MSE: L = 2·λmax(UᵀU/n),
 * where U is the n×4 design matrix of (1, u, u², u³). Gradient descent with
 * lr ≤ 1/L decreases the (convex quadratic) MSE at every step.
 */
export function cubicSmoothness(xs: number[]): number {
	const n = xs.length;
	if (n === 0) throw new Error('cubicSmoothness: xs must be non-empty');
	const G = Array.from({ length: 4 }, () => new Array<number>(4).fill(0));
	for (const x of xs) {
		const u = cubicFeature(x);
		const p = [1, u, u * u, u * u * u];
		for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) G[j][k] += p[j] * p[k];
	}
	for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) G[j][k] /= n;
	return 2 * Math.max(...symmetricEigenvalues(G));
}

/**
 * Default step size for each family.
 *  - cubic : 1/L (guaranteed monotone decrease, see cubicSmoothness).
 *  - sine  : fixed 0.2 — the sine MSE is non-convex in φ; its curvature in
 *    (a, c) is ≤ 2 and in φ is ≤ 2a², so 0.2 is stable for |a| ≲ 2, which
 *    covers the demo's parameter range. Heuristic, documented as such.
 */
export function defaultLearningRate(family: ModelFamily, xs: number[]): number {
	return family === 'cubic' ? 1 / cubicSmoothness(xs) : 0.2;
}

/**
 * Canonical form of a sine parameter vector: a ≥ 0 and φ ∈ (−π, π].
 * a·sin(x+φ) = (−a)·sin(x+φ+π), so this never changes the function.
 */
export function normalizeSine(theta: readonly number[]): number[] {
	let [a, phi] = theta;
	const c = theta[2];
	if (a < 0) {
		a = -a;
		phi += Math.PI;
	}
	phi = phi - 2 * Math.PI * Math.ceil((phi - Math.PI) / (2 * Math.PI));
	return [a, phi, c];
}

// ─── Conformal analysis ──────────────────────────────

export interface ConformalAnalysis {
	/** Conformal half-width q̂: ⌈(n+1)(1−α)⌉-th smallest calibration residual (+∞ if > n). */
	qHat: number;
	/** Empirical test coverage of [f̂(x) − q̂, f̂(x) + q̂]. */
	testCoverage: number;
	/** Calibration MSE of the frozen model. */
	calMse: number;
}

/**
 * Split-conformal constant-width interval for a frozen model f̂_θ
 * (course_sources/typst/set_valued.typ, « Intervalles de largeur constante »
 * + Algorithme 6.2). Scores S_i = |Y_i − f̂(X_i)| on the calibration split,
 * q̂ = residualQuantile(S, α), then empirical coverage on the test split.
 * Nothing here depends on the quality of θ: Théorème 6.1 only needs the
 * calibration and test points to be exchangeable given the frozen model.
 */
export function conformalAnalysis(
	family: ModelFamily,
	theta: readonly number[],
	data: SineData,
	alpha: number
): ConformalAnalysis {
	assertAlpha(alpha);
	const { cal, test } = data;
	const scores = cal.x.map((x, i) => Math.abs(cal.y[i] - predict(family, theta, x)));
	const qHat = residualQuantile(scores, alpha);
	const intervals = test.x.map((x): [number, number] => {
		const p = predict(family, theta, x);
		return [p - qHat, p + qHat];
	});
	return {
		qHat,
		testCoverage: conditionalCoverageRate(intervals, test.y),
		calMse: mse(family, theta, cal.x, cal.y)
	};
}

/**
 * Half-width of the oracle interval of the toy model: with homoscedastic
 * Gaussian noise the highest-density region of Y | X = x is
 * sin(x) ± σ·Φ⁻¹(1 − α/2), of constant width — the floor that a perfect
 * model approaches (see the oracle section of the lesson; site's own toy
 * computation).
 */
export function oracleHalfWidth(sigma: number, alpha: number): number {
	if (!(sigma > 0)) throw new Error(`sigma must be > 0 (got ${sigma})`);
	assertAlpha(alpha);
	return sigma * gaussianQuantile(1 - alpha / 2);
}

/**
 * Exact conditional coverage at a point x0 of the interval [p − q, p + q]
 * centred on the prediction p = f̂(x0), when Y | X = x0 ~ N(sin x0, σ²):
 *   P(Y ∈ C(x0) | X = x0) = Φ((p + q − sin x0)/σ) − Φ((p − q − sin x0)/σ).
 * Illustrates « Efficacité marginale : garantie sur la population moyenne,
 * pas localement » (course_sources/typst/set_valued.typ, « Limitations ») —
 * this local value can be far below 1 − α for a bad model.
 */
export function localCoverage(prediction: number, qHat: number, x0: number, sigma: number): number {
	if (!(sigma > 0)) throw new Error(`sigma must be > 0 (got ${sigma})`);
	if (!(qHat >= 0)) throw new Error(`qHat must be ≥ 0 (got ${qHat})`);
	if (qHat === Infinity) return 1;
	const m = trueFunction(x0);
	return (
		gaussianCDF((prediction + qHat - m) / sigma) - gaussianCDF((prediction - qHat - m) / sigma)
	);
}
