<script lang="ts">
	/**
	 * Conformal regression (constant-width interval): validity does not depend
	 * on the model, the width does.
	 *
	 * Source: course_sources/typst/set_valued.typ — « Intervalles de largeur
	 * constante », Algorithme 6.2, Théorème 6.1, « Avantages » (model-agnostic,
	 * robust to a misspecified model) and « Limitations » (set size grows when
	 * the model performs poorly; marginal, not local, guarantee).
	 *
	 * Toy model (site's own construction, see conformal-model-quality.ts):
	 * y = sin(x) + N(0, σ²) homoscedastic, x ~ U[0, 2π]; models fitted by plain
	 * gradient descent on the training split. All numbers come from
	 * $lib/math/conformal-model-quality.
	 *
	 * The plot is hand-rolled SVG (same projection conventions as
	 * PredictionIntervalVisualizer.svelte): no chart component currently offers
	 * bands + click-to-place markers. Swap for a real component if one is built.
	 */
	import {
		X_DOMAIN,
		conformalAnalysis,
		defaultLearningRate,
		generateSineData,
		gdStep,
		localCoverage,
		mse,
		normalizeSine,
		oracleHalfWidth,
		predict,
		trueFunction,
		type ModelFamily
	} from '$lib/math/conformal-model-quality';
	import { linspace } from '$lib/math/util';
	import Figure from '$lib/components/charts/Figure.svelte';
	import SliderGrid from '$lib/components/layout/SliderGrid.svelte';
	import Slider from '$lib/components/controls/Slider.svelte';
	import Button from '$lib/components/controls/Button.svelte';
	import RadioGroup from '$lib/components/controls/RadioGroup.svelte';
	import RadioButton from '$lib/components/controls/RadioButton.svelte';
	import KatexInline from '$lib/components/narrative/KatexInline.svelte';

	// ─── Constants ──────────────────────────────────────────────
	const PLOT_W = 600;
	const PLOT_H = 340;
	const PAD = { top: 14, right: 16, bottom: 36, left: 44 };
	const INNER_W = PLOT_W - PAD.left - PAD.right;
	const INNER_H = PLOT_H - PAD.top - PAD.bottom;
	const [X_MIN, X_MAX] = X_DOMAIN;
	// Fixed y-range so the band does not "jump" while the model is optimised.
	const Y_MIN = -3.2;
	const Y_MAX = 3.2;

	const TRACE_W = 600;
	const TRACE_H = 130;
	const TPAD = { top: 12, right: 16, bottom: 26, left: 44 };
	const TRACE_IW = TRACE_W - TPAD.left - TPAD.right;
	const TRACE_IH = TRACE_H - TPAD.top - TPAD.bottom;

	const N_TRAIN = 60;
	const N_CAL = 100;
	const N_TEST = 500;
	const CURVE_XS = linspace(X_MIN, X_MAX, 220);

	// Animation: one GD step per frame. The sine family converges in ~10 full
	// steps, so its step is scaled down purely to make the shrinkage visible.
	const ANIM_LR_SCALE: Record<ModelFamily, number> = { sine: 0.15, cubic: 1 };
	const MAX_ITER = 1500;
	const STOP_REL_TOL = 1e-6;

	const F_MODEL_SINE = String.raw`\hat f(x) = a\,\sin(x+\varphi) + c`;
	const F_MODEL_CUBIC = String.raw`\hat f(x) = w_0 + w_1 u + w_2 u^2 + w_3 u^3,\ u = x/\pi - 1`;
	const F_DATA = String.raw`y = \sin x + \varepsilon,\ \varepsilon \sim \mathcal N(0,\sigma^2)`;
	const F_INTERVAL = String.raw`[\hat f(x_0) - \hat q,\ \hat f(x_0) + \hat q]`;
	const F_ORACLE = String.raw`\sin x_0 \pm \sigma\,\Phi^{-1}(1-\alpha/2)`;

	// ─── State ──────────────────────────────────────────────────
	let family = $state<ModelFamily>('sine');
	// Default start: a poor sinusoid (damped amplitude + wrong phase).
	let a = $state(0.4);
	let phi = $state(1.4);
	let c = $state(0);
	let w = $state<number[]>([0, 0, 0, 0]);
	let alpha = $state(0.1);
	let sigma = $state(0.3);
	let seed = $state(42);
	let x0 = $state(Math.PI / 2);

	let running = $state(false);
	let iter = $state(0);
	let history = $state<{ iter: number; width: number }[]>([]);
	let rafId: number | null = null;

	// ─── Derived ────────────────────────────────────────────────
	const theta = $derived(family === 'sine' ? [a, phi, c] : w);
	const data = $derived(
		generateSineData({ nTrain: N_TRAIN, nCal: N_CAL, nTest: N_TEST, sigma, seed })
	);
	const analysis = $derived(conformalAnalysis(family, theta, data, alpha));
	const qHat = $derived(analysis.qHat);
	const oracleQ = $derived(oracleHalfWidth(sigma, alpha));
	const pred0 = $derived(predict(family, theta, x0));
	const local0 = $derived(localCoverage(pred0, qHat, x0, sigma));
	const trainMse = $derived(mse(family, theta, data.train.x, data.train.y));

	// ─── Projection ─────────────────────────────────────────────
	function sx(x: number): number {
		return PAD.left + ((x - X_MIN) / (X_MAX - X_MIN)) * INNER_W;
	}
	function sy(y: number): number {
		return PAD.top + ((Y_MAX - y) / (Y_MAX - Y_MIN)) * INNER_H;
	}
	function pathOf(f: (x: number) => number): string {
		return CURVE_XS.map(
			(x, i) => `${i === 0 ? 'M' : 'L'}${sx(x).toFixed(2)},${sy(f(x)).toFixed(2)}`
		).join('');
	}

	const truePath = $derived(pathOf(trueFunction));
	const modelPath = $derived(pathOf((x) => predict(family, theta, x)));
	const bandPath = $derived.by(() => {
		const up = CURVE_XS.map(
			(x, i) =>
				`${i === 0 ? 'M' : 'L'}${sx(x).toFixed(2)},${sy(predict(family, theta, x) + qHat).toFixed(2)}`
		).join('');
		const down = [...CURVE_XS]
			.reverse()
			.map((x) => `L${sx(x).toFixed(2)},${sy(predict(family, theta, x) - qHat).toFixed(2)}`)
			.join('');
		return `${up}${down}Z`;
	});

	const PI_TICKS = [
		{ v: 0, label: '0' },
		{ v: Math.PI / 2, label: 'π/2' },
		{ v: Math.PI, label: 'π' },
		{ v: (3 * Math.PI) / 2, label: '3π/2' },
		{ v: 2 * Math.PI, label: '2π' }
	];
	const Y_TICKS = [-3, -2, -1, 0, 1, 2, 3];

	// ─── Trace of 2q̂ along the optimisation ─────────────────────
	const traceScale = $derived.by(() => {
		const maxIter = Math.max(10, ...history.map((h) => h.iter));
		const maxW = Math.max(2 * oracleQ, ...history.map((h) => h.width)) * 1.08;
		return { maxIter, maxW };
	});
	function tx(i: number): number {
		return TPAD.left + (i / traceScale.maxIter) * TRACE_IW;
	}
	function ty(v: number): number {
		return TPAD.top + (1 - v / traceScale.maxW) * TRACE_IH;
	}
	const tracePath = $derived(
		history
			.map((h, i) => `${i === 0 ? 'M' : 'L'}${tx(h.iter).toFixed(2)},${ty(h.width).toFixed(2)}`)
			.join('')
	);

	// ─── Optimisation (animated gradient descent) ───────────────
	function setTheta(next: number[]) {
		if (family === 'sine') {
			const n = normalizeSine(next);
			a = n[0];
			phi = n[1];
			c = n[2];
		} else {
			w = next;
		}
	}

	function stop() {
		if (rafId !== null) cancelAnimationFrame(rafId);
		rafId = null;
		running = false;
	}

	function tick() {
		const xs = data.train.x;
		const ys = data.train.y;
		const lr = defaultLearningRate(family, xs) * ANIM_LR_SCALE[family];
		const before = mse(family, theta, xs, ys);
		setTheta(gdStep(family, theta, xs, ys, lr));
		iter += 1;
		const after = mse(family, theta, xs, ys);
		history = [...history, { iter, width: 2 * qHat }];
		const converged = (before - after) / Math.max(before, 1e-12) < STOP_REL_TOL;
		if (converged || iter >= MAX_ITER) {
			stop();
			return;
		}
		rafId = requestAnimationFrame(tick);
	}

	function optimise() {
		if (running) {
			stop();
			return;
		}
		iter = 0;
		history = [{ iter: 0, width: 2 * qHat }];
		running = true;
		rafId = requestAnimationFrame(tick);
	}

	function manualChange() {
		stop();
		history = [];
	}

	function degradeToLine() {
		manualChange();
		if (family === 'sine') {
			a = 0;
			phi = 0;
			c = 0;
		} else {
			w = [0, 0, 0, 0];
		}
	}

	function wrongPhase() {
		manualChange();
		family = 'sine';
		a = 1;
		phi = Math.PI / 2;
		c = 0;
	}

	function regenerate() {
		manualChange();
		seed += 1;
	}

	// Stop the animation when the family changes or the component unmounts.
	let lastFamily: ModelFamily = 'sine';
	$effect(() => {
		if (family !== lastFamily) {
			lastFamily = family;
			manualChange();
		}
	});
	$effect(() => () => {
		if (rafId !== null) cancelAnimationFrame(rafId);
	});

	// ─── Choosing x₀ (click + keyboard) ─────────────────────────
	function clampX(x: number): number {
		return Math.min(X_MAX, Math.max(X_MIN, x));
	}
	function onPlotClick(event: MouseEvent) {
		const target = event.currentTarget as SVGGraphicsElement;
		const svg = target.ownerSVGElement;
		const ctm = svg?.getScreenCTM();
		if (!svg || !ctm) return;
		const pt = svg.createSVGPoint();
		pt.x = event.clientX;
		pt.y = event.clientY;
		const p = pt.matrixTransform(ctm.inverse());
		x0 = clampX(X_MIN + ((p.x - PAD.left) / INNER_W) * (X_MAX - X_MIN));
	}
	// Keyboard equivalent of the click: ←/→ move x₀ by π/40 (Shift: π/8).
	// Less precise than pointer placement, but covers the whole domain.
	function onPlotKey(event: KeyboardEvent) {
		const step = event.shiftKey ? Math.PI / 8 : Math.PI / 40;
		if (event.key === 'ArrowLeft') {
			x0 = clampX(x0 - step);
			event.preventDefault();
		} else if (event.key === 'ArrowRight') {
			x0 = clampX(x0 + step);
			event.preventDefault();
		}
	}

	function fmt(v: number, d = 3): string {
		return Number.isFinite(v) ? v.toFixed(d) : '∞';
	}
	function pct(v: number): string {
		return `${(v * 100).toFixed(1)} %`;
	}
</script>

<div class="cmq-demo">
	<p class="demo-subtitle">
		Données <KatexInline formula={F_DATA} />. Le score est le résidu absolu, l'intervalle est
		<KatexInline formula={F_INTERVAL} />. Dégradez le modèle ou lancez l'optimisation et observez la
		largeur.
	</p>

	<Figure type="chart">
		<svg
			viewBox={`0 0 ${PLOT_W} ${PLOT_H}`}
			width="100%"
			role="img"
			aria-label="Données, modèle et intervalle conforme au point x0"
		>
			<defs>
				<clipPath id="cmq-clip">
					<rect x={PAD.left} y={PAD.top} width={INNER_W} height={INNER_H} />
				</clipPath>
			</defs>

			<!-- grid + axes -->
			{#each Y_TICKS as t (t)}
				<line
					x1={PAD.left}
					x2={PAD.left + INNER_W}
					y1={sy(t)}
					y2={sy(t)}
					stroke="var(--color-border)"
					stroke-width="0.5"
					opacity="0.5"
				/>
				<text
					x={PAD.left - 6}
					y={sy(t) + 3}
					text-anchor="end"
					font-size="9"
					font-family="var(--font-mono)"
					fill="var(--color-text-muted)">{t}</text
				>
			{/each}
			{#each PI_TICKS as t (t.label)}
				<text
					x={sx(t.v)}
					y={PAD.top + INNER_H + 16}
					text-anchor="middle"
					font-size="10"
					fill="var(--color-text-muted)">{t.label}</text
				>
			{/each}
			<text
				x={PAD.left + INNER_W / 2}
				y={PLOT_H - 3}
				text-anchor="middle"
				font-size="10"
				fill="var(--color-text-muted)">x</text
			>

			<g clip-path="url(#cmq-clip)">
				<!-- conformal band -->
				<path d={bandPath} fill="var(--color-belief)" opacity="0.12" />

				<!-- calibration points -->
				{#each data.cal.x as cx, i (i)}
					<circle
						cx={sx(cx)}
						cy={sy(data.cal.y[i])}
						r="2.4"
						fill="var(--color-text-muted)"
						opacity="0.55"
					/>
				{/each}

				<!-- true regression function -->
				<path
					d={truePath}
					fill="none"
					stroke="var(--color-positive)"
					stroke-width="1.6"
					stroke-dasharray="5 4"
				/>
				<!-- model -->
				<path d={modelPath} fill="none" stroke="var(--color-belief)" stroke-width="2.4" />

				<!-- x0 guide -->
				<line
					x1={sx(x0)}
					x2={sx(x0)}
					y1={PAD.top}
					y2={PAD.top + INNER_H}
					stroke="var(--color-text-muted)"
					stroke-width="0.8"
					stroke-dasharray="2 3"
				/>

				<!-- oracle interval at x0 (true conditional law) -->
				<line
					x1={sx(x0) + 9}
					x2={sx(x0) + 9}
					y1={sy(trueFunction(x0) + oracleQ)}
					y2={sy(trueFunction(x0) - oracleQ)}
					stroke="var(--color-positive)"
					stroke-width="3"
					stroke-linecap="round"
					opacity="0.85"
				/>

				<!-- conformal interval at x0 -->
				<line
					x1={sx(x0)}
					x2={sx(x0)}
					y1={sy(pred0 + qHat)}
					y2={sy(pred0 - qHat)}
					stroke="var(--color-surprise)"
					stroke-width="4"
				/>
				<line
					x1={sx(x0) - 7}
					x2={sx(x0) + 7}
					y1={sy(pred0 + qHat)}
					y2={sy(pred0 + qHat)}
					stroke="var(--color-surprise)"
					stroke-width="2.5"
				/>
				<line
					x1={sx(x0) - 7}
					x2={sx(x0) + 7}
					y1={sy(pred0 - qHat)}
					y2={sy(pred0 - qHat)}
					stroke="var(--color-surprise)"
					stroke-width="2.5"
				/>
				<circle cx={sx(x0)} cy={sy(pred0)} r="4" fill="var(--color-surprise)" />
				<text
					x={sx(x0) + (x0 > Math.PI * 1.5 ? -16 : 16)}
					y={sy(pred0) + 4}
					text-anchor={x0 > Math.PI * 1.5 ? 'end' : 'start'}
					font-size="11"
					font-weight="700"
					font-family="var(--font-mono)"
					fill="var(--color-surprise)">2q̂ = {fmt(2 * qHat, 2)}</text
				>
			</g>

			<line
				x1={PAD.left}
				y1={PAD.top + INNER_H}
				x2={PAD.left + INNER_W}
				y2={PAD.top + INNER_H}
				stroke="var(--color-border)"
			/>
			<line
				x1={PAD.left}
				y1={PAD.top}
				x2={PAD.left}
				y2={PAD.top + INNER_H}
				stroke="var(--color-border)"
			/>

			<!-- click-to-place overlay (keyboard: ←/→) -->
			<rect
				class="hit"
				x={PAD.left}
				y={PAD.top}
				width={INNER_W}
				height={INNER_H}
				fill="transparent"
				role="slider"
				tabindex="0"
				aria-label="Position du point x0 (flèches gauche/droite pour déplacer)"
				aria-valuemin={X_MIN}
				aria-valuemax={X_MAX}
				aria-valuenow={x0}
				onclick={onPlotClick}
				onkeydown={onPlotKey}
			/>
		</svg>
	</Figure>

	<div class="legend">
		<span><i class="sw sw-model"></i>modèle <KatexInline formula="\hat f" /></span>
		<span><i class="sw sw-true"></i>vraie fonction sin x</span>
		<span><i class="sw sw-band"></i>bande conforme</span>
		<span><i class="sw sw-int"></i>intervalle conforme en x₀</span>
		<span><i class="sw sw-oracle"></i>intervalle oracle <KatexInline formula={F_ORACLE} /></span>
		<span><i class="sw sw-cal"></i>points de calibration</span>
	</div>

	<div class="metrics">
		<div class="metric">
			<span class="m-label">Demi-largeur q̂</span>
			<span class="m-value">{fmt(qHat)}</span>
			<span class="m-sub">oracle : {fmt(oracleQ)} (× {fmt(qHat / oracleQ, 2)})</span>
		</div>
		<div class="metric">
			<span class="m-label">Couverture test (marginale)</span>
			<span class="m-value" class:ok={analysis.testCoverage >= 1 - alpha - 0.03}>
				{pct(analysis.testCoverage)}
			</span>
			<span class="m-sub">cible ≥ {pct(1 - alpha)}</span>
		</div>
		<div class="metric">
			<span class="m-label">Couverture locale en x₀</span>
			<span class="m-value" class:low={local0 < 1 - alpha - 0.05}>{pct(local0)}</span>
			<span class="m-sub">exacte, sachant X = x₀</span>
		</div>
		<div class="metric">
			<span class="m-label">MSE (calibration)</span>
			<span class="m-value">{fmt(analysis.calMse)}</span>
			<span class="m-sub">σ² = {fmt(sigma * sigma)}</span>
		</div>
	</div>

	<div class="actions">
		<Button variant="primary" onclick={optimise}>
			{running ? '⏸ Pause' : '▶ Optimiser le modèle'}
		</Button>
		<Button variant="outline" onclick={degradeToLine}>Dégrader → droite</Button>
		<Button variant="outline" onclick={wrongPhase}>Mauvaise phase</Button>
		<Button variant="ghost" onclick={regenerate}>↻ Nouvelles données</Button>
	</div>

	<RadioGroup label="Famille de modèles">
		<RadioButton value="sine" label="Sinusoïde" bind:groupValue={family} />
		<RadioButton value="cubic" label="Polynôme de degré 3" bind:groupValue={family} />
	</RadioGroup>
	<p class="model-formula">
		<KatexInline formula={family === 'sine' ? F_MODEL_SINE : F_MODEL_CUBIC} />
		{#if family === 'cubic'}
			<span class="coefs">w = ({w.map((v) => v.toFixed(2)).join(', ')})</span>
		{/if}
		{#if running || history.length > 0}
			<span class="coefs">· itération {iter}, MSE entraînement {fmt(trainMse)}</span>
		{/if}
	</p>

	<SliderGrid variant="outline">
		<div class="grp">
			{#if family === 'sine'}
				<div class="gttl">Paramètres du modèle</div>
				<Slider
					bind:value={a}
					min={0}
					max={1.5}
					step={0.01}
					label="Amplitude a"
					onchange={manualChange}
				/>
				<Slider
					bind:value={phi}
					min={-Math.PI}
					max={Math.PI}
					step={0.01}
					label="Déphasage φ"
					onchange={manualChange}
				/>
				<Slider
					bind:value={c}
					min={-1.5}
					max={1.5}
					step={0.01}
					label="Décalage c"
					onchange={manualChange}
				/>
			{:else}
				<div class="gttl">Paramètres du modèle</div>
				<p class="hint">
					Les 4 coefficients sont appris par descente de gradient ; « Dégrader → droite » remet w =
					0.
				</p>
			{/if}
		</div>
		<div class="grp">
			<div class="gttl">Méthode et données</div>
			<Slider bind:value={alpha} min={0.02} max={0.3} step={0.01} label="α" />
			<Slider bind:value={sigma} min={0.05} max={0.8} step={0.01} label="Bruit σ" />
			<Slider bind:value={x0} min={X_MIN} max={X_MAX} step={0.01} label="Point x₀" />
		</div>
	</SliderGrid>

	<div class="trace">
		<div class="gttl">Largeur 2q̂ au fil de l'optimisation</div>
		{#if history.length > 1}
			<svg
				viewBox={`0 0 ${TRACE_W} ${TRACE_H}`}
				width="100%"
				role="img"
				aria-label="Largeur de l'intervalle en fonction de l'itération"
			>
				<line
					x1={TPAD.left}
					x2={TPAD.left + TRACE_IW}
					y1={ty(2 * oracleQ)}
					y2={ty(2 * oracleQ)}
					stroke="var(--color-positive)"
					stroke-dasharray="5 4"
				/>
				<text
					x={TPAD.left + TRACE_IW - 4}
					y={ty(2 * oracleQ) - 4}
					text-anchor="end"
					font-size="9"
					fill="var(--color-positive)">largeur oracle {fmt(2 * oracleQ, 2)}</text
				>
				<path d={tracePath} fill="none" stroke="var(--color-surprise)" stroke-width="2" />
				<line
					x1={TPAD.left}
					y1={TPAD.top + TRACE_IH}
					x2={TPAD.left + TRACE_IW}
					y2={TPAD.top + TRACE_IH}
					stroke="var(--color-border)"
				/>
				<line
					x1={TPAD.left}
					y1={TPAD.top}
					x2={TPAD.left}
					y2={TPAD.top + TRACE_IH}
					stroke="var(--color-border)"
				/>
				<text
					x={TPAD.left - 6}
					y={TPAD.top + 8}
					text-anchor="end"
					font-size="9"
					font-family="var(--font-mono)"
					fill="var(--color-text-muted)">{fmt(traceScale.maxW, 1)}</text
				>
				<text
					x={TPAD.left - 6}
					y={TPAD.top + TRACE_IH}
					text-anchor="end"
					font-size="9"
					font-family="var(--font-mono)"
					fill="var(--color-text-muted)">0</text
				>
				<text
					x={TPAD.left + TRACE_IW}
					y={TRACE_H - 6}
					text-anchor="end"
					font-size="9"
					fill="var(--color-text-muted)">itération {traceScale.maxIter}</text
				>
			</svg>
		{:else}
			<p class="hint">Lancez « Optimiser le modèle » pour suivre la largeur de l'intervalle.</p>
		{/if}
	</div>

	<p class="cap">
		<strong>La garantie ne dépend pas du modèle, la largeur si.</strong> Quel que soit
		<KatexInline formula="\hat f" /> — droite, sinusoïde déphasée ou modèle optimisé —, la couverture
		test reste proche de <KatexInline formula="1-\alpha" /> : le quantile des résidus de calibration absorbe
		l'erreur du modèle. Le prix d'un mauvais modèle est payé en largeur : les résidus sont plus grands,
		donc <KatexInline formula="\hat q" /> aussi. En optimisant, la largeur décroît vers celle de l'intervalle
		oracle (bruit irréductible seul). La couverture locale en
		<KatexInline formula="x_0" /> rappelle que la garantie est <em>marginale</em> : avec un modèle
		mal phasé, l'intervalle peut manquer complètement la vraie loi en certains points et la
		sur-couvrir ailleurs.
		<em
			>Petit problème synthétique seedé (bruit gaussien homoscédastique, {N_TRAIN} points d'entraînement,
			{N_CAL} de calibration, {N_TEST} de test) ; l'animation ralentit volontairement le pas de descente
			de gradient pour rendre la décroissance visible.</em
		>
	</p>
</div>

<style>
	.cmq-demo {
		display: flex;
		flex-direction: column;
		gap: 0.9rem;
		width: 100%;
		max-width: 680px;
		margin: 0 auto;
	}
	.demo-subtitle {
		margin: 0;
		font-size: 0.85rem;
		color: var(--color-text-muted);
		line-height: 1.5;
	}
	.hit {
		cursor: crosshair;
	}
	.hit:focus-visible {
		outline: 2px solid var(--color-belief);
		outline-offset: -2px;
	}
	.legend {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem 1rem;
		font-size: 0.76rem;
		color: var(--color-text-muted);
	}
	.legend span {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
	}
	.sw {
		display: inline-block;
		width: 18px;
		height: 3px;
		border-radius: 2px;
	}
	.sw-model {
		background: var(--color-belief);
	}
	.sw-true {
		background: repeating-linear-gradient(90deg, var(--color-positive) 0 5px, transparent 5px 8px);
	}
	.sw-band {
		height: 10px;
		background: var(--color-belief);
		opacity: 0.2;
	}
	.sw-int {
		width: 4px;
		height: 14px;
		background: var(--color-surprise);
	}
	.sw-oracle {
		width: 3px;
		height: 14px;
		background: var(--color-positive);
	}
	.sw-cal {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--color-text-muted);
	}
	.metrics {
		display: grid;
		grid-template-columns: repeat(4, 1fr);
		gap: 0.6rem;
	}
	.metric {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.15rem;
		padding: 0.55rem 0.4rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md, 8px);
		text-align: center;
	}
	.m-label {
		font-size: 0.66rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--color-text-muted);
	}
	.m-value {
		font-family: var(--font-mono);
		font-size: 1.1rem;
		font-weight: 700;
		color: var(--color-text);
	}
	.m-value.ok {
		color: var(--color-positive);
	}
	.m-value.low {
		color: var(--color-surprise);
	}
	.m-sub {
		font-size: 0.68rem;
		font-family: var(--font-mono);
		color: var(--color-text-muted);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.model-formula {
		margin: 0;
		font-size: 0.85rem;
		color: var(--color-text-muted);
	}
	.coefs {
		margin-left: 0.5rem;
		font-family: var(--font-mono);
		font-size: 0.75rem;
	}
	.grp {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.gttl {
		font-size: 0.75rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--color-text-muted);
	}
	.hint {
		margin: 0;
		font-size: 0.8rem;
		color: var(--color-text-muted);
	}
	.trace {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
	}
	.cap {
		margin: 0;
		font-size: 0.82rem;
		line-height: 1.65;
		color: var(--color-text-muted);
	}
	.cap strong {
		color: var(--color-text);
	}
	@media (max-width: 560px) {
		.metrics {
			grid-template-columns: repeat(2, 1fr);
		}
	}
</style>
