/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { EvaluationScoreDocument, TraceSummary } from '@kbn/evals-common';
import { MAX_SCORES_PER_QUERY } from '@kbn/evals-common';
import type {
  StoredExampleDetails,
  TranscriptExperiment,
  TranscriptHydration,
} from './transcript_report';
import {
  buildTranscriptReport,
  collectRepetitionRefs,
  collectScoredExamples,
  exampleKey,
  exampleDetailsFilters,
  expectedOutputsByExample,
  filterToOverlappingExamples,
  renderTranscriptHtml,
  renderTranscriptMarkdown,
  repetitionKey,
} from './transcript_report';

const createScore = ({
  experimentId,
  exampleId,
  repetitionIndex = 0,
  score,
  evaluator = 'Factuality',
  traceId,
  datasetId = 'ds-1',
  datasetName = 'Alert triage',
  modelId = 'model-x',
  direction,
  kind,
}: {
  experimentId: string;
  exampleId: string;
  repetitionIndex?: number;
  score: number | null;
  evaluator?: string;
  traceId?: string | null;
  datasetId?: string;
  datasetName?: string;
  modelId?: string;
  direction?: 'maximize' | 'minimize' | 'neutral';
  kind?: 'llm' | 'code';
}): EvaluationScoreDocument => ({
  '@timestamp': '2026-05-01T11:00:00.000Z',
  experiment_id: experimentId,
  example: {
    id: exampleId,
    index: Number(exampleId.replace(/\D/g, '')) || 0,
    input: { question: `preview of ${exampleId}` },
    dataset: { id: datasetId, name: datasetName },
  },
  task: {
    trace_id: traceId,
    repetition_index: repetitionIndex,
    model: { id: modelId, family: 'x', provider: 'p' },
  },
  evaluator: {
    name: evaluator,
    score,
    ...(direction ? { direction } : {}),
    ...(kind ? { kind } : {}),
  },
  metadata: { execution_id: experimentId, suite_id: 'suite', total_repetitions: 1 },
});

const experiment = (
  experimentId: string,
  scores: EvaluationScoreDocument[],
  capped = false
): TranscriptExperiment => ({ experimentId, scores, capped });

const output = (answer: string, tools: string[] = []): StoredExampleDetails => ({
  input: { question: 'Full question text?' },
  output: {
    steps: tools.map((tool_id) => ({ type: 'tool_call', tool_id })),
    messages: [{ message: 'Full question text?' }, { message: answer }],
  },
});

const createHydration = (overrides: Partial<TranscriptHydration> = {}): TranscriptHydration => ({
  details: new Map(),
  traces: new Map(),
  expected: new Map(),
  ...overrides,
});

const detailKey = (experimentId: string, exampleId: string, repetitionIndex = 0): string =>
  repetitionKey({ experimentId, datasetId: 'ds-1', exampleId, repetitionIndex });

const traceSummary = (overrides: Partial<TraceSummary> = {}): TraceSummary => ({
  toolIds: ['platform.core.search'],
  steps: [{ type: 'tool', toolId: 'platform.core.search' }],
  inputTokens: 1200,
  outputTokens: 300,
  answer: 'Answer from the trace',
  ...overrides,
});

describe('transcript report', () => {
  describe('pairing', () => {
    it('lines up the same example and repetition across experiments', () => {
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', repetitionIndex: 0, score: 1 }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', repetitionIndex: 1, score: 0.5 }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', repetitionIndex: 1, score: 0 }),
      ]);

      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [a, b],
        hydration: createHydration(),
      });

      expect(report.examples).toHaveLength(1);
      const [example] = report.examples;
      expect(example.repetitions.map((r) => r.repetitionIndex)).toEqual([0, 1]);
      expect(example.repetitions[0].cells.map((cell) => cell?.experimentId)).toEqual([
        'exp-a',
        undefined,
      ]);
      expect(example.repetitions[1].cells.map((cell) => cell?.experimentId)).toEqual([
        'exp-a',
        'exp-b',
      ]);
    });

    it('averages an example across repetitions for the gap', () => {
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', repetitionIndex: 0, score: 1 }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', repetitionIndex: 1, score: 0 }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 0.1 }),
      ]);

      const [example] = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [a, b],
        hydration: createHydration(),
      }).examples;

      expect(example.gap).toBeCloseTo(0.4);
    });

    it('keeps only the examples every experiment scored and counts the rest', () => {
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-2', score: 1 }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-9', score: 1, datasetId: 'only-a' }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 1 }),
      ]);

      const { experiments, droppedExamples } = filterToOverlappingExamples([a, b]);

      expect(experiments[0].scores.map((s) => s.example.id)).toEqual(['ex-1']);
      expect(droppedExamples).toBe(2);
      expect(collectRepetitionRefs(experiments)).toHaveLength(2);

      const report = buildTranscriptReport({
        experiments,
        droppedExamples,
        hydration: createHydration(),
      });
      expect(report.examples.map((example) => example.exampleId)).toEqual(['ex-1']);
      expect(report.warnings).toContain(
        '2 example(s) were not scored by every experiment and are left out.'
      );
    });

    it('keeps only the examples both experiments scored when each has examples the other lacks', () => {
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-2', score: 1 }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-2', score: 1 }),
        createScore({ experimentId: 'exp-b', exampleId: 'ex-3', score: 1 }),
      ]);

      const { experiments, droppedExamples } = filterToOverlappingExamples([a, b]);
      const report = buildTranscriptReport({
        experiments,
        droppedExamples,
        hydration: createHydration(),
      });

      expect(report.examples.map((example) => example.exampleId)).toEqual(['ex-2']);
      expect(droppedExamples).toBe(2);
      expect(report.warnings).toContain(
        '2 example(s) were not scored by every experiment and are left out.'
      );
    });

    it('keeps only the examples every experiment scored, within a dataset the experiments share', () => {
      // exp-a's ds-only-a/ex-1 and exp-b's ds-only-b/ex-1 share an example id but not a dataset, so
      // neither is common; only ds-shared/ex-1, scored by both, is kept.
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1, datasetId: 'ds-shared' }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1, datasetId: 'ds-only-a' }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 1, datasetId: 'ds-shared' }),
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 1, datasetId: 'ds-only-b' }),
      ]);

      const { experiments, droppedExamples } = filterToOverlappingExamples([a, b]);
      const report = buildTranscriptReport({
        experiments,
        droppedExamples,
        hydration: createHydration(),
      });

      expect(report.examples.map(({ datasetId, exampleId }) => [datasetId, exampleId])).toEqual([
        ['ds-shared', 'ex-1'],
      ]);
      expect(droppedExamples).toBe(2);
      expect(report.warnings).toContain(
        '2 example(s) were not scored by every experiment and are left out.'
      );
    });

    it('throws when no example is scored by every experiment', () => {
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-2', score: 1 }),
      ]);

      expect(() => filterToOverlappingExamples([a, b])).toThrow('No overlapping examples');
    });
  });

  describe('sorting', () => {
    it('puts the example with the largest sort-evaluator gap first', () => {
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 0.9 }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-2', score: 1 }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-3', score: 0.5 }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 0.8 }),
        createScore({ experimentId: 'exp-b', exampleId: 'ex-2', score: 0 }),
        createScore({ experimentId: 'exp-b', exampleId: 'ex-3', score: 0.2 }),
      ]);

      const { examples } = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [a, b],
        hydration: createHydration(),
      });

      expect(examples.map((example) => example.exampleId)).toEqual(['ex-2', 'ex-3', 'ex-1']);
    });

    it('sorts by the evaluator named in sortEvaluator', () => {
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1, evaluator: 'Other' }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-2', score: 1, evaluator: 'Other' }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 0.9, evaluator: 'Other' }),
        createScore({ experimentId: 'exp-b', exampleId: 'ex-2', score: 0.1, evaluator: 'Other' }),
      ]);

      const { examples, warnings } = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [a, b],
        hydration: createHydration(),
        sortEvaluator: 'Other',
      });

      expect(examples.map((example) => example.exampleId)).toEqual(['ex-2', 'ex-1']);
      expect(warnings).toEqual([]);
    });

    it('warns about the requested sort evaluator when no example has it', () => {
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-2', score: 1, evaluator: 'Other' }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1, evaluator: 'Other' }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 1, evaluator: 'Other' }),
      ]);

      const { experiments, droppedExamples } = filterToOverlappingExamples([a, b]);
      const { examples, warnings } = buildTranscriptReport({
        experiments,
        droppedExamples,
        hydration: createHydration(),
      });

      expect(examples.map((example) => example.exampleId)).toEqual(['ex-1']);
      expect(warnings).toContain(
        '1 example(s) were not scored by every experiment and are left out.'
      );
      expect(warnings.some((warning) => warning.includes('"Factuality"'))).toBe(true);
    });

    it('sorts by the evaluator with the most scored examples when the requested one is absent', () => {
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1, evaluator: 'criteria' }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-2', score: 0, evaluator: 'criteria' }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1, evaluator: 'Rare' }),
      ]);
      const b = experiment('exp-b', [
        createScore({
          experimentId: 'exp-b',
          exampleId: 'ex-1',
          score: 0.9,
          evaluator: 'criteria',
        }),
        createScore({ experimentId: 'exp-b', exampleId: 'ex-2', score: 1, evaluator: 'criteria' }),
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 1, evaluator: 'Rare' }),
      ]);

      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [a, b],
        hydration: createHydration(),
      });

      expect(report.sortEvaluator).toBe('criteria');
      expect(report.sorted).toBe(true);
      expect(report.examples.map((example) => example.exampleId)).toEqual(['ex-2', 'ex-1']);
      expect(report.warnings).toEqual([
        'Sort evaluator "Factuality" has no scores in these experiments; sorted by "criteria" instead (available: criteria, Rare).',
      ]);
      expect(renderTranscriptMarkdown(report)).toContain(
        'sorted by the largest criteria gap between experiments'
      );
    });

    it('claims no fallback when the requested evaluator is the only candidate', () => {
      // Factuality is scored by one experiment only and nothing else exists: the sort resolves to
      // Factuality itself, so there is no "instead" to report.
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [
          experiment('exp-a', [
            createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
          ]),
        ],
        hydration: createHydration(),
      });

      expect(report.sortEvaluator).toBe('Factuality');
      expect(report.sorted).toBe(false);
      expect(report.warnings.some((warning) => warning.includes('sorted by "'))).toBe(false);
      // The one warning that applies: nothing can be sorted by gap.
      expect(report.warnings).toEqual([
        'No example has a "Factuality" score in two or more experiments, so examples are not sorted by score gap.',
      ]);
    });

    describe('when the requested sort evaluator has no scores', () => {
      interface EvaluatorSpec {
        name: string;
        values: number[];
        direction?: 'maximize' | 'minimize' | 'neutral';
        kind?: 'llm' | 'code';
      }
      const sortedBy = (specs: EvaluatorSpec[]): string => {
        const docs = (experimentId: string) =>
          experiment(
            experimentId,
            specs.flatMap(({ name, values, direction, kind }) =>
              values.map((score, i) =>
                createScore({
                  experimentId,
                  exampleId: `ex-${i + 1}`,
                  score,
                  evaluator: name,
                  direction,
                  kind,
                })
              )
            )
          );
        return buildTranscriptReport({
          droppedExamples: 0,
          experiments: [docs('exp-a'), docs('exp-b')],
          hydration: createHydration(),
        }).sortEvaluator;
      };

      it('prefers a maximize judge over a minimize cost metric with more scored examples', () => {
        const docs = (experimentId: string) =>
          experiment(experimentId, [
            ...[0.5, 0.4, 0.6].map((score, i) =>
              createScore({
                experimentId,
                exampleId: `ex-${i + 1}`,
                score,
                evaluator: 'Estimated Cost (USD)',
                direction: 'minimize',
                kind: 'code',
              })
            ),
            ...[1, 0.5].map((score, i) =>
              createScore({
                experimentId,
                exampleId: `ex-${i + 1}`,
                score,
                evaluator: 'criteria',
                direction: 'maximize',
                kind: 'llm',
              })
            ),
          ]);

        const report = buildTranscriptReport({
          droppedExamples: 0,
          experiments: [docs('exp-a'), docs('exp-b')],
          hydration: createHydration(),
        });

        expect(report.sortEvaluator).toBe('criteria');
        expect(report.warnings).toEqual([
          'Sort evaluator "Factuality" has no scores in these experiments; sorted by "criteria" instead (available: criteria, Estimated Cost (USD)).',
        ]);
      });

      it('skips an evaluator scored in only one experiment while another has gap coverage', () => {
        const a = experiment('exp-a', [
          createScore({
            experimentId: 'exp-a',
            exampleId: 'ex-1',
            score: 1,
            evaluator: 'OneSided',
            direction: 'maximize',
            kind: 'llm',
          }),
          createScore({
            experimentId: 'exp-a',
            exampleId: 'ex-1',
            score: 1,
            evaluator: 'Rows',
            direction: 'maximize',
            kind: 'code',
          }),
        ]);
        const b = experiment('exp-b', [
          createScore({
            experimentId: 'exp-b',
            exampleId: 'ex-1',
            score: 0.5,
            evaluator: 'Rows',
            direction: 'maximize',
            kind: 'code',
          }),
        ]);

        expect(
          buildTranscriptReport({
            droppedExamples: 0,
            experiments: [a, b],
            hydration: createHydration(),
          })
        ).toMatchObject({ sortEvaluator: 'Rows', sorted: true });
      });

      it('falls back when the requested evaluator is scored in only one experiment', () => {
        const a = experiment('exp-a', [
          createScore({
            experimentId: 'exp-a',
            exampleId: 'ex-1',
            score: 1,
            evaluator: 'Factuality',
          }),
          createScore({
            experimentId: 'exp-a',
            exampleId: 'ex-1',
            score: 1,
            evaluator: 'criteria',
          }),
        ]);
        const b = experiment('exp-b', [
          createScore({
            experimentId: 'exp-b',
            exampleId: 'ex-1',
            score: 0,
            evaluator: 'criteria',
          }),
        ]);

        const report = buildTranscriptReport({
          droppedExamples: 0,
          experiments: [a, b],
          hydration: createHydration(),
        });

        expect(report.sortEvaluator).toBe('criteria');
        expect(report.warnings).toEqual([
          'Sort evaluator "Factuality" has no example scored by 2+ experiments; sorted by "criteria" instead (available: criteria, Factuality).',
        ]);
      });

      it('keeps the requested evaluator once an example is scored by two experiments', () => {
        const docs = (experimentId: string, score: number) =>
          experiment(experimentId, [
            createScore({ experimentId, exampleId: 'ex-1', score, evaluator: 'Factuality' }),
          ]);

        expect(
          buildTranscriptReport({
            droppedExamples: 0,
            experiments: [docs('exp-a', 1), docs('exp-b', 0)],
            hydration: createHydration(),
          })
        ).toMatchObject({ sortEvaluator: 'Factuality', warnings: [] });
      });

      it('ranks a maximize judge above a maximize code check', () => {
        expect(
          sortedBy([
            { name: 'Compliance', values: [1, 1, 1], direction: 'maximize', kind: 'code' },
            { name: 'criteria', values: [1, 0], direction: 'maximize', kind: 'llm' },
          ])
        ).toBe('criteria');
      });

      it('uses the [0,1] tier for documents without a direction or kind', () => {
        expect(
          sortedBy([
            { name: 'Tool Calls', values: [3, 12, 5] },
            { name: 'Old Quality', values: [1, 0.5] },
          ])
        ).toBe('Old Quality');
      });

      it('ranks a [0,1] maximize evaluator above another maximize evaluator', () => {
        expect(
          sortedBy([
            { name: 'Rows', values: [10, 20, 30], direction: 'maximize', kind: 'code' },
            { name: 'Ratio', values: [0.2, 0.9], direction: 'maximize', kind: 'code' },
          ])
        ).toBe('Ratio');
      });

      it('skips neutral and minimize evaluators while a maximize one exists', () => {
        expect(
          sortedBy([
            { name: 'Latency', values: [1, 2, 3], direction: 'minimize', kind: 'code' },
            { name: 'Tool Calls', values: [1, 2, 3], direction: 'neutral', kind: 'code' },
            { name: 'Rows', values: [10, 20], direction: 'maximize', kind: 'code' },
          ])
        ).toBe('Rows');
      });

      it('breaks ties by scored-example count, then by name', () => {
        expect(
          sortedBy([
            { name: 'B', values: [1, 1], direction: 'maximize', kind: 'llm' },
            { name: 'A', values: [1, 1], direction: 'maximize', kind: 'llm' },
            { name: 'C', values: [1], direction: 'maximize', kind: 'llm' },
          ])
        ).toBe('A');
        expect(
          sortedBy([
            { name: 'A', values: [1], direction: 'maximize', kind: 'llm' },
            { name: 'B', values: [1, 1], direction: 'maximize', kind: 'llm' },
          ])
        ).toBe('B');
      });

      it('falls back to a minimize metric when nothing else exists', () => {
        expect(
          sortedBy([
            { name: 'Estimated Cost (USD)', values: [0.5, 0.4], direction: 'minimize' },
            { name: 'Latency', values: [1, 2, 3], direction: 'minimize' },
          ])
        ).toBe('Latency');
      });
    });

    it('does not claim a sort in the header when no example has a gap', () => {
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: null }),
      ]);

      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [a, b],
        hydration: createHydration(),
      });

      expect(renderTranscriptMarkdown(report)).toContain('1 example(s), in dataset order.');
      expect(renderTranscriptMarkdown(report)).not.toContain('sorted by the largest');
      expect(renderTranscriptHtml(report)).not.toContain('sorted by the largest');
    });

    it('keeps the requested evaluator and says once that nothing is sorted when no evaluator has gap coverage', () => {
      // Factuality is scored by exp-a only and Relevance (a judge, so the higher-ranked fallback)
      // by exp-b only: neither can sort anything, so there is no evaluator to fall back to and no
      // "instead" to report, even though Relevance would otherwise outrank Factuality.
      const a = experiment('exp-a', [
        createScore({
          experimentId: 'exp-a',
          exampleId: 'ex-1',
          score: 1,
          evaluator: 'Factuality',
        }),
      ]);
      const b = experiment('exp-b', [
        createScore({
          experimentId: 'exp-b',
          exampleId: 'ex-1',
          score: 0,
          evaluator: 'Relevance',
          direction: 'maximize',
          kind: 'llm',
        }),
      ]);

      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [a, b],
        hydration: createHydration(),
      });

      expect(report.sortEvaluator).toBe('Factuality');
      expect(report.sorted).toBe(false);
      const sortWarnings = report.warnings.filter((warning) => /sort/i.test(warning));
      expect(sortWarnings).toEqual([
        'No example has a "Factuality" score in two or more experiments, so examples are not sorted by score gap.',
      ]);
      expect(
        report.warnings.some((warning) => warning.includes('sorted by "Relevance" instead'))
      ).toBe(false);
    });

    it('puts the examples without a gap after the ones with a gap, in dataset order', () => {
      // Insertion order matters for the comparator: the no-gap example is met first here, so the
      // comparator also sees (has gap, no gap) pairs and must send the gap-less one last.
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-3', score: 1 }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-2', score: 0.5 }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 1 }),
        createScore({ experimentId: 'exp-b', exampleId: 'ex-2', score: 0 }),
      ]);
      // ex-3 is scored by one experiment only, so it has no gap; ex-1 has a real gap of 0 and ex-2
      // has 0.5. A zero gap still sorts ahead of "no gap".
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [a, b],
        hydration: createHydration(),
      });

      expect(report.sorted).toBe(true);
      expect(report.examples.map((example) => [example.exampleId, example.gap])).toEqual([
        ['ex-2', 0.5],
        ['ex-1', 0],
        ['ex-3', undefined],
      ]);
    });
  });

  describe('answers', () => {
    const scores = [
      createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1, traceId: 'trace-a' }),
    ];

    it('prefers the stored output over the trace', () => {
      const hydration = createHydration({
        details: new Map([[detailKey('exp-a', 'ex-1'), output('Stored answer', ['stored.tool'])]]),
        traces: new Map([['trace-a', traceSummary()]]),
      });

      const [{ repetitions }] = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [experiment('exp-a', scores)],
        hydration,
      }).examples;
      const [cell] = repetitions[0].cells;

      expect(cell).toMatchObject({
        answer: 'Stored answer',
        answerSource: 'output',
        toolTrail: ['stored.tool'],
        toolTrailSource: 'output',
        // tokens only exist on the trace
        inputTokens: 1200,
        outputTokens: 300,
        trace: 'available',
      });
    });

    it('falls back to the trace when the stored output records no reply', () => {
      // The answer helper takes the last stored message, and the stored messages carry no role:
      // a run that ended before the model replied leaves the question as that last message.
      const noReply: StoredExampleDetails = {
        input: { question: 'Full question text?' },
        output: {
          steps: [{ type: 'tool_call', tool_id: 'platform.core.search' }],
          messages: [{ message: 'Full question text?' }],
        },
      };
      const hydration = createHydration({
        details: new Map([[detailKey('exp-a', 'ex-1'), noReply]]),
        traces: new Map([['trace-a', traceSummary()]]),
      });

      const [cell] = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [experiment('exp-a', scores)],
        hydration,
      }).examples[0].repetitions[0].cells;

      expect(cell).toMatchObject({
        answer: 'Answer from the trace',
        answerSource: 'trace',
        // The stored output still recorded the tool call, so it remains the authority on tools.
        toolTrail: ['platform.core.search'],
        toolTrailSource: 'output',
      });
    });

    it('keeps a reply that equals another string of a question-shaped input', () => {
      // Only an input with no question-style key is compared against its other string values: the
      // run could not have echoed a question it was not asked, but a reply may well repeat one.
      const hydration = createHydration({
        details: new Map([
          [
            detailKey('exp-a', 'ex-1'),
            {
              input: { question: 'What is 2 + 2?', answerKey: '4' },
              output: { steps: [], messages: [{ message: 'What is 2 + 2?' }, { message: '4' }] },
            },
          ],
        ]),
      });

      const [cell] = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [experiment('exp-a', scores)],
        hydration,
      }).examples[0].repetitions[0].cells;

      expect(cell).toMatchObject({ answer: '4', answerSource: 'output' });
    });

    it('falls back to the trace when the input has a question key that is blank', () => {
      // An empty or blank string is not a question, so the input has none to compare with and its
      // other string values are compared instead, as for an input without a question-style key.
      for (const blank of ['', '   ']) {
        const hydration = createHydration({
          details: new Map([
            [
              detailKey('exp-a', 'ex-1'),
              {
                input: { alert: 'Disk is full on host-7', question: blank },
                output: {
                  steps: [],
                  messages: [{ message: 'Disk is full on host-7' }],
                },
              },
            ],
          ]),
          traces: new Map([['trace-a', traceSummary()]]),
        });

        const [cell] = buildTranscriptReport({
          droppedExamples: 0,
          experiments: [experiment('exp-a', scores)],
          hydration,
        }).examples[0].repetitions[0].cells;

        expect(cell?.answer).toBe('Answer from the trace');
        expect(cell?.answerSource).toBe('trace');
      }
    });

    it('falls back to the trace when the only stored message is the input it was given', () => {
      // Not every dataset asks a question in a `question` key. When the stored input is an object
      // without one, the text the run echoed as its first message is one of the input's own string
      // values, and a run that ended before the model replied leaves it as the only message.
      const alert = 'Rule "Elastic Defend - Malware" matched on host web-01 at 09:14';
      const echoed: StoredExampleDetails = {
        input: { alert },
        output: { steps: [], messages: [{ message: alert }] },
      };
      const hydration = createHydration({
        details: new Map([[detailKey('exp-a', 'ex-1'), echoed]]),
        traces: new Map([['trace-a', traceSummary()]]),
      });

      const [cell] = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [experiment('exp-a', scores)],
        hydration,
      }).examples[0].repetitions[0].cells;

      expect(cell).toMatchObject({ answer: 'Answer from the trace', answerSource: 'trace' });
    });

    it('falls back to the trace when the stored output is missing', () => {
      const hydration = createHydration({
        details: new Map([[detailKey('exp-a', 'ex-1'), { input: null, output: null }]]),
        traces: new Map([['trace-a', traceSummary()]]),
      });

      const [cell] = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [experiment('exp-a', scores)],
        hydration,
      }).examples[0].repetitions[0].cells;

      expect(cell).toMatchObject({
        answer: 'Answer from the trace',
        answerSource: 'trace',
        toolTrail: ['platform.core.search'],
        toolTrailSource: 'trace',
      });
    });

    describe('tool trail source', () => {
      const build = (hydration: TranscriptHydration) =>
        buildTranscriptReport({
          droppedExamples: 0,
          experiments: [experiment('exp-a', scores)],
          hydration,
        });

      it('reports none, from the output, when a readable output made no tool calls and there is no trace', () => {
        const noTrace = [createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 })];
        const report = buildTranscriptReport({
          droppedExamples: 0,
          experiments: [experiment('exp-a', noTrace)],
          hydration: createHydration({
            details: new Map([[detailKey('exp-a', 'ex-1'), output('Stored answer')]]),
          }),
        });
        const [cell] = report.examples[0].repetitions[0].cells;

        expect(cell).toMatchObject({ toolTrail: [], toolTrailSource: 'output' });
        expect(renderTranscriptMarkdown(report)).toContain('| Tools | none |');
      });

      it('keeps the output as the authority when the trace lists tools the output does not', () => {
        const [cell] = build(
          createHydration({
            details: new Map([[detailKey('exp-a', 'ex-1'), output('Stored answer')]]),
            traces: new Map([['trace-a', traceSummary()]]),
          })
        ).examples[0].repetitions[0].cells;

        expect(cell).toMatchObject({ toolTrail: [], toolTrailSource: 'output' });
      });

      it('reads the tool trail from the trace when the output has an answer but no steps', () => {
        const [cell] = build(
          createHydration({
            details: new Map([
              [
                detailKey('exp-a', 'ex-1'),
                { input: null, output: { messages: [{ message: 'Stored answer' }] } },
              ],
            ]),
            traces: new Map([['trace-a', traceSummary()]]),
          })
        ).examples[0].repetitions[0].cells;

        expect(cell).toMatchObject({
          answerSource: 'output',
          toolTrail: ['platform.core.search'],
          toolTrailSource: 'trace',
        });
      });

      it('escapes a backslash before a pipe so the pipe cannot end the cell', () => {
        const markdown = renderTranscriptMarkdown(
          build(
            createHydration({
              details: new Map([[detailKey('exp-a', 'ex-1'), output('FROM logs \\| LIMIT 1')]]),
            })
          )
        );

        // Source `\|` renders as `\\\|`: an escaped backslash, then an escaped pipe.
        expect(markdown).toContain('| Answer | FROM logs \\\\\\| LIMIT 1 |');
      });

      it('does not add backslashes to a sort evaluator name or warning outside tables', () => {
        const report = build(createHydration());
        const markdown = renderTranscriptMarkdown({
          ...report,
          sorted: true,
          sortEvaluator: 'A|B',
          warnings: ['saw a | pipe\nand a <tag>'],
        });

        expect(markdown).toContain('sorted by the largest A|B gap');
        expect(markdown).toContain('A|B gap:');
        expect(markdown).toContain('> **Warning:** saw a | pipe and a &lt;tag>');
        expect(markdown).not.toContain('A\\|B');
      });

      it('leaves backslashes that are not before a pipe alone', () => {
        const markdown = renderTranscriptMarkdown(
          build(
            createHydration({
              details: new Map([[detailKey('exp-a', 'ex-1'), output('Path `C:\\Windows\\Temp`')]]),
            })
          )
        );

        expect(markdown).toContain('| Answer | Path `C:\\Windows\\Temp` |');
      });

      it('doubles a backslash at the end of a line, so the line break after it survives', () => {
        // `\<br>` is an escaped literal `<` to a GFM renderer: the row would show the text `<br>`
        // and lose the break. A shell continuation or a Windows path at a line end does this.
        const markdown = renderTranscriptMarkdown(
          build(
            createHydration({
              details: new Map([[detailKey('exp-a', 'ex-1'), output('cd \\\nls')]]),
            })
          )
        );

        expect(markdown).toContain('| Answer | cd \\\\<br>ls |');
      });

      it('renders an empty trace answer as unavailable', () => {
        const report = build(
          createHydration({ traces: new Map([['trace-a', traceSummary({ answer: '' })]]) })
        );

        expect(renderTranscriptMarkdown(report)).toContain('| Answer | unavailable |');
      });

      it('stays unavailable when neither the output nor a trace can be read', () => {
        const noTrace = [createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 })];
        const report = buildTranscriptReport({
          droppedExamples: 0,
          experiments: [experiment('exp-a', noTrace)],
          hydration: createHydration({
            details: new Map([[detailKey('exp-a', 'ex-1'), { input: null, output: null }]]),
          }),
        });
        const [cell] = report.examples[0].repetitions[0].cells;

        expect(cell).toMatchObject({ toolTrailSource: 'unavailable' });
        expect(renderTranscriptMarkdown(report)).toContain('| Tools | unavailable |');
      });
    });

    it('falls back to the trace when the output has no final message', () => {
      const hydration = createHydration({
        details: new Map([[detailKey('exp-a', 'ex-1'), { input: null, output: { steps: [] } }]]),
        traces: new Map([['trace-a', traceSummary()]]),
      });

      const [cell] = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [experiment('exp-a', scores)],
        hydration,
      }).examples[0].repetitions[0].cells;

      expect(cell?.answerSource).toBe('trace');
    });

    it('shows a trace with no spans as unavailable, never as zero', () => {
      const hydration = createHydration({
        details: new Map([[detailKey('exp-a', 'ex-1'), { input: null, output: null }]]),
        traces: new Map([['trace-a', null]]),
      });
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [experiment('exp-a', scores)],
        hydration,
      });
      const [cell] = report.examples[0].repetitions[0].cells;

      expect(cell).toMatchObject({
        answerSource: 'unavailable',
        toolTrailSource: 'unavailable',
        trace: 'unavailable',
      });
      expect(cell?.inputTokens).toBeUndefined();

      const markdown = renderTranscriptMarkdown(report);
      expect(markdown).toContain('unavailable (trace has no spans or could not be read)');
      expect(markdown).not.toContain('in 0 / out 0');
    });

    it('says when a score has no trace id at all', () => {
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [
          experiment('exp-a', [
            createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
          ]),
        ],
        hydration: createHydration(),
      });

      expect(report.examples[0].repetitions[0].cells[0]?.trace).toBe('none');
      expect(renderTranscriptMarkdown(report)).toContain('unavailable (no trace id)');
    });

    it('takes the question from the full input and the expected answer from the dataset', () => {
      const hydration = createHydration({
        details: new Map([[detailKey('exp-a', 'ex-1'), output('A')]]),
        expected: new Map([[exampleKey('ds-1', 'ex-1'), { expected: 'The reference answer' }]]),
      });

      const [example] = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [experiment('exp-a', scores)],
        hydration,
      }).examples;

      expect(example.question).toBe('Full question text?');
      expect(example.expected).toBe('The reference answer');
    });

    it('renders an object input without a question-style key as pretty JSON', () => {
      const doc = createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 });
      doc.example.input = { alert: { id: 'a-1', severity: 'high' }, tags: ['sql'] };

      const [example] = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [experiment('exp-a', [doc])],
        hydration: createHydration(),
      }).examples;

      expect(example.question).toBe(JSON.stringify(doc.example.input, null, 2));
      expect(example.question).toContain('"severity": "high"');
    });

    it('reads the question from whichever question-style key holds a string', () => {
      const questionFor = (input: Record<string, unknown>): string => {
        const doc = createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 });
        doc.example.input = input;
        return buildTranscriptReport({
          droppedExamples: 0,
          experiments: [experiment('exp-a', [doc])],
          hydration: createHydration(),
        }).examples[0].question;
      };

      // A blank key holds no question, so a later key that has one is read, as the echo check reads it.
      expect(questionFor({ question: '', prompt: 'third key' })).toBe('third key');
      expect(questionFor({ question: '  ', input: 'second key' })).toBe('second key');
      expect(questionFor({ input: 'second key', prompt: 'third key' })).toBe('second key');
      expect(questionFor({ query: 'fourth key' })).toBe('fourth key');
      // A non-string value in an earlier key does not count.
      expect(questionFor({ question: 42, prompt: 'usable' })).toBe('usable');
    });

    it('shows an empty question when the input is null or absent, instead of the literal null', () => {
      const questionFor = (input: unknown): string => {
        const doc = createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 });
        doc.example.input = input as typeof doc.example.input;
        return buildTranscriptReport({
          droppedExamples: 0,
          experiments: [experiment('exp-a', [doc])],
          hydration: createHydration(),
        }).examples[0].question;
      };

      expect(questionFor(null)).toBe('');
      expect(questionFor(undefined)).toBe('');
    });

    it('shows a string input verbatim', () => {
      const doc = createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 });
      doc.example.input = 'plain question' as unknown as typeof doc.example.input;

      const [example] = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [experiment('exp-a', [doc])],
        hydration: createHydration(),
      }).examples;

      expect(example.question).toBe('plain question');
    });

    it('treats a score document without a repetition index as repetition 0', () => {
      const { repetition_index: _omitted, ...task } = createScore({
        experimentId: 'exp-a',
        exampleId: 'ex-1',
        score: 1,
      }).task;
      const doc = {
        ...createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
        task,
      } as unknown as EvaluationScoreDocument;

      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [experiment('exp-a', [doc])],
        hydration: createHydration({
          details: new Map([[detailKey('exp-a', 'ex-1'), output('Stored for repetition 0')]]),
        }),
      });

      expect(report.examples[0].repetitions.map((r) => r.repetitionIndex)).toEqual([0]);
      // The stored output is looked up under repetition 0, so the answer is read.
      expect(report.examples[0].repetitions[0].cells[0]).toMatchObject({
        repetitionIndex: 0,
        answer: 'Stored for repetition 0',
        answerSource: 'output',
      });
      expect(collectRepetitionRefs([experiment('exp-a', [doc])])).toEqual([
        { experimentId: 'exp-a', datasetId: 'ds-1', exampleId: 'ex-1', repetitionIndex: 0 },
      ]);
    });

    describe('expected answer matching', () => {
      const datasetExamples = [
        { id: 'hash-a', input: { question: 'first' }, output: { expected: 'First' } },
        { id: 'hash-b', input: { question: 'second' }, output: { expected: 'Second' } },
      ];

      it('matches by input when the dataset order differs from the score order', () => {
        // Scores numbered "0" and "1" in run order; the dataset has since been reordered.
        const { expected, byPosition } = expectedOutputsByExample(
          'ds-1',
          [...datasetExamples].reverse(),
          [
            { id: '0', index: 0, input: { question: 'first' } },
            { id: '1', index: 1, input: { question: 'second' } },
          ]
        );

        expect(expected.get(exampleKey('ds-1', '0'))).toEqual({ expected: 'First' });
        expect(expected.get(exampleKey('ds-1', '1'))).toEqual({ expected: 'Second' });
        expect(byPosition.size).toBe(0);
      });

      it('ignores key order when comparing inputs', () => {
        const { expected } = expectedOutputsByExample(
          'ds-1',
          [{ id: 'h', input: { a: 1, b: { c: 2, d: 3 } }, output: 'match' }],
          [{ id: '0', index: 0, input: { b: { d: 3, c: 2 }, a: 1 } }]
        );

        expect(expected.get(exampleKey('ds-1', '0'))).toBe('match');
      });

      it('matches inputs that hold arrays and nested arrays whatever their key order', () => {
        const { expected, byPosition } = expectedOutputsByExample(
          'ds-1',
          [
            {
              id: 'hash-a',
              input: { tags: ['alert', 'triage'], filters: [{ k: 'a', v: 1 }] },
              output: 'match',
            },
          ],
          [
            {
              id: '0',
              index: 0,
              input: { filters: [{ v: 1, k: 'a' }], tags: ['alert', 'triage'] },
            },
          ]
        );

        expect(expected.get(exampleKey('ds-1', '0'))).toBe('match');
        expect(byPosition.size).toBe(0);
      });

      it('keeps arrays ordered, so a reordered list is a different input', () => {
        const { expected, byPosition } = expectedOutputsByExample(
          'ds-1',
          [{ id: 'hash-a', input: { tags: ['alert', 'triage'] }, output: 'match' }],
          [{ id: '0', index: 0, input: { tags: ['triage', 'alert'] } }]
        );

        // Not the same input: only the position fallback can pair them.
        expect([...expected.keys()]).toEqual([exampleKey('ds-1', '0')]);
        expect([...byPosition]).toEqual([exampleKey('ds-1', '0')]);
      });

      it('gives an input with an undefined field its own key, distinct from the input without it', () => {
        // stableStringify writes `undefined` out instead of dropping the field as JSON.stringify would.
        const { expected, byPosition } = expectedOutputsByExample(
          'ds-1',
          [
            { id: 'hash-a', input: { question: 'q' }, output: 'without field' },
            { id: 'hash-b', input: { question: 'q', extra: undefined }, output: 'with field' },
          ],
          [{ id: '0', index: 0, input: { question: 'q', extra: undefined } }]
        );

        // The scored input matches hash-b by input, not hash-a by position.
        expect(expected.get(exampleKey('ds-1', '0'))).toBe('with field');
        expect(byPosition.size).toBe(0);
      });

      it('falls back to the hashed id, then reports a position-only match', () => {
        const { expected, byPosition } = expectedOutputsByExample('ds-1', datasetExamples, [
          { id: 'hash-b', index: 7 },
          { id: '0', index: 0 },
        ]);

        expect(expected.get(exampleKey('ds-1', 'hash-b'))).toEqual({ expected: 'Second' });
        expect(expected.get(exampleKey('ds-1', '0'))).toEqual({ expected: 'First' });
        expect([...byPosition]).toEqual([exampleKey('ds-1', '0')]);
      });

      it('does not hand the same duplicate-input dataset example to two scored examples', () => {
        const duplicates = [
          { id: 'd1', input: { question: 'same' }, output: { expected: 'One' } },
          { id: 'd2', input: { question: 'same' }, output: { expected: 'Two' } },
        ];

        const { expected, byPosition } = expectedOutputsByExample('ds-1', duplicates, [
          { id: 'd1', index: 7 },
          { id: 'x', index: 0, input: { question: 'same' } },
        ]);

        expect(expected.get(exampleKey('ds-1', 'd1'))).toEqual({ expected: 'One' });
        expect(expected.get(exampleKey('ds-1', 'x'))).toEqual({ expected: 'Two' });
        expect(byPosition.size).toBe(0);
      });

      it('keeps duplicate-input examples on their own id or position, whatever the score order', () => {
        const duplicates = [
          { id: 'd1', input: { question: 'same' }, output: { expected: 'One' } },
          { id: 'd2', input: { question: 'same' }, output: { expected: 'Two' } },
          { id: 'd3', input: { question: 'same' }, output: { expected: 'Three' } },
        ];

        const { expected } = expectedOutputsByExample('ds-1', duplicates, [
          { id: 'x', index: 2, input: { question: 'same' } },
          { id: 'd2', index: 9, input: { question: 'same' } },
          { id: 'y', index: 0, input: { question: 'same' } },
        ]);

        expect(expected.get(exampleKey('ds-1', 'x'))).toEqual({ expected: 'Three' });
        expect(expected.get(exampleKey('ds-1', 'd2'))).toEqual({ expected: 'Two' });
        expect(expected.get(exampleKey('ds-1', 'y'))).toEqual({ expected: 'One' });
      });

      it('lets a later input match keep the dataset example an earlier id match points at', () => {
        const dataset = [
          { id: 'd1', input: { question: 'first' }, output: { expected: 'One' } },
          { id: 'd2', input: { question: 'second' }, output: { expected: 'Two' } },
        ];

        const { expected } = expectedOutputsByExample('ds-1', dataset, [
          { id: 'd1', index: 9 },
          { id: 'x', index: 8, input: { question: 'first' } },
        ]);

        expect(expected.get(exampleKey('ds-1', 'x'))).toEqual({ expected: 'One' });
        expect(expected.has(exampleKey('ds-1', 'd1'))).toBe(false);
      });

      it('does not re-match an input-matched dataset example by id or position', () => {
        const dataset = [
          { id: 'd1', input: { question: 'first' }, output: { expected: 'One' } },
          { id: 'd2', input: { question: 'second' }, output: { expected: 'Two' } },
        ];

        const { expected, byPosition } = expectedOutputsByExample('ds-1', dataset, [
          { id: 'x', index: 5, input: { question: 'first' } },
          { id: 'd1', index: 1 },
          { id: 'y', index: 0 },
        ]);

        expect(expected.get(exampleKey('ds-1', 'x'))).toEqual({ expected: 'One' });
        expect(expected.get(exampleKey('ds-1', 'd1'))).toEqual({ expected: 'Two' });
        expect(expected.has(exampleKey('ds-1', 'y'))).toBe(false);
        expect([...byPosition]).toEqual([exampleKey('ds-1', 'd1')]);
      });

      it('lets a later exact match keep the dataset example an earlier position guess points at', () => {
        const dataset = [
          { id: 'd1', input: { question: 'first' }, output: { expected: 'One' } },
          { id: 'd2', input: { question: 'second' }, output: { expected: 'Two' } },
        ];

        // "early" has no input or id match and its index points at d2, which "late" matches by input.
        const { expected, byPosition } = expectedOutputsByExample('ds-1', dataset, [
          { id: 'early', index: 1, input: { question: 'unknown' } },
          { id: 'late', index: 9, input: { question: 'second' } },
        ]);

        expect(expected.get(exampleKey('ds-1', 'late'))).toEqual({ expected: 'Two' });
        expect(expected.has(exampleKey('ds-1', 'early'))).toBe(false);
        expect(byPosition.size).toBe(0);
      });

      it('lets a later id match keep the dataset example an earlier position guess points at', () => {
        const dataset = [
          { id: 'd1', output: { expected: 'One' } },
          { id: 'd2', output: { expected: 'Two' } },
        ];

        const { expected, byPosition } = expectedOutputsByExample('ds-1', dataset, [
          { id: 'early', index: 1 },
          { id: 'd2', index: 9 },
        ]);

        expect(expected.get(exampleKey('ds-1', 'd2'))).toEqual({ expected: 'Two' });
        expect(expected.has(exampleKey('ds-1', 'early'))).toBe(false);
        expect(byPosition.size).toBe(0);
      });

      it('warns how many expected answers were matched by position only', () => {
        const report = buildTranscriptReport({
          droppedExamples: 0,
          experiments: [
            experiment('exp-a', [
              createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
            ]),
          ],
          hydration: createHydration({
            expectedByPosition: new Set([exampleKey('ds-1', 'ex-1')]),
          }),
        });

        expect(report.warnings).toContain(
          'Expected answers for 1 example(s) were matched by dataset position only; they may be wrong if the dataset changed.'
        );
      });

      describe('with the scores API shape (score docs carry no example.input)', () => {
        const withoutInput = (doc: EvaluationScoreDocument): EvaluationScoreDocument => ({
          ...doc,
          example: { ...doc.example, input: undefined },
        });
        const scoreDoc = (experimentId: string, exampleId: string) =>
          withoutInput(createScore({ experimentId, exampleId, score: 1 }));
        const detail = (question: string): StoredExampleDetails => ({
          input: { question },
          output: null,
        });
        const dataset = [
          { id: 'hash-a', input: { question: 'first' }, output: { expected: 'First' } },
          { id: 'hash-b', input: { question: 'second' }, output: { expected: 'Second' } },
        ];

        it('takes each example input from the stored details', () => {
          const experiments = [
            experiment('exp-a', [scoreDoc('exp-a', '0'), scoreDoc('exp-a', '1')]),
            experiment('exp-b', [scoreDoc('exp-b', '0'), scoreDoc('exp-b', '1')]),
          ];
          const details = new Map([
            [detailKey('exp-b', '0'), detail('first')],
            [detailKey('exp-a', '1'), detail('second')],
          ]);

          expect(collectScoredExamples(experiments, details).get('ds-1')).toEqual([
            { id: '0', index: 0, input: { question: 'first' } },
            { id: '1', index: 1, input: { question: 'second' } },
          ]);
        });

        it('keeps the expected answer with its input when the dataset order differs', () => {
          const experiments = [
            experiment('exp-a', [scoreDoc('exp-a', '0'), scoreDoc('exp-a', '1')]),
          ];
          const details = new Map([
            [detailKey('exp-a', '0'), detail('first')],
            [detailKey('exp-a', '1'), detail('second')],
          ]);

          const { expected, byPosition } = expectedOutputsByExample(
            'ds-1',
            [...dataset].reverse(),
            [...(collectScoredExamples(experiments, details).get('ds-1') ?? [])]
          );

          expect(expected.get(exampleKey('ds-1', '0'))).toEqual({ expected: 'First' });
          expect(expected.get(exampleKey('ds-1', '1'))).toEqual({ expected: 'Second' });
          expect(byPosition.size).toBe(0);
        });

        it('falls back to id, then position with a warning, when details are missing', () => {
          const experiments = [
            experiment('exp-a', [scoreDoc('exp-a', 'hash-b'), scoreDoc('exp-a', '0')]),
          ];
          const details = new Map<string, StoredExampleDetails | null>([
            [detailKey('exp-a', 'hash-b'), null],
          ]);

          const scored = collectScoredExamples(experiments, details).get('ds-1') ?? [];
          const { expected, byPosition } = expectedOutputsByExample('ds-1', dataset, scored);

          expect(scored.every(({ input }) => input === undefined)).toBe(true);
          expect(expected.get(exampleKey('ds-1', 'hash-b'))).toEqual({ expected: 'Second' });
          expect(expected.get(exampleKey('ds-1', '0'))).toEqual({ expected: 'First' });
          expect([...byPosition]).toEqual([exampleKey('ds-1', '0')]);

          const report = buildTranscriptReport({
            droppedExamples: 0,
            experiments,
            hydration: createHydration({ expectedByPosition: byPosition }),
          });
          expect(report.warnings).toContain(
            'Expected answers for 1 example(s) were matched by dataset position only; they may be wrong if the dataset changed.'
          );
        });
      });
    });
  });

  describe('example details filters', () => {
    it('scopes the details read to the execution only when a suite is given', () => {
      expect(exampleDetailsFilters('suite', 'exp-a')).toEqual({ executionId: 'exp-a' });
      expect(exampleDetailsFilters(undefined, 'exp-a')).toBeUndefined();
    });
  });

  describe('cap warning', () => {
    it('does not claim that examples are missing, because the scores API cannot report that', () => {
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [
          experiment(
            'exp-a',
            [createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 })],
            true
          ),
        ],
        hydration: createHydration(),
      });

      const warning = report.warnings.find((line) => line.includes('exp-a'));
      expect(warning).toContain('reached the');
      expect(warning).toMatch(/may be missing/);
      expect(warning).not.toMatch(/are missing/);
    });

    it('names every experiment that hit the scores API cap', () => {
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [
          experiment(
            'exp-a',
            [createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 })],
            true
          ),
          experiment('exp-b', [
            createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 1 }),
          ]),
        ],
        hydration: createHydration(),
      });

      const capWarnings = report.warnings.filter((warning) => warning.includes('cap'));
      expect(capWarnings).toHaveLength(1);
      expect(capWarnings[0]).toContain('exp-a');
      expect(capWarnings[0]).toContain(MAX_SCORES_PER_QUERY.toLocaleString('en-US'));
      expect(renderTranscriptMarkdown(report)).toContain('> **Warning:**');
      expect(renderTranscriptHtml(report)).toContain('class="warning"');
    });

    it('writes why the expected answers of an unread dataset are missing into the report', () => {
      // A dataset that could not be read leaves the expected column empty without the reader of
      // the file knowing, so the report carries the same warning the command logs.
      const omitted =
        'Could not read dataset ds-1 (422 Unprocessable Entity); its expected answers are omitted.';
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [
          experiment('exp-a', [
            createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
          ]),
        ],
        hydration: createHydration({ unreadDatasets: [omitted] }),
      });

      expect(report.warnings).toContain(omitted);
      const md = renderTranscriptMarkdown(report);
      expect(md).toContain(`> **Warning:** ${omitted}`);
      expect(renderTranscriptHtml(report)).toContain(`<div class="warning">${omitted}</div>`);
    });
  });

  describe('html', () => {
    it('escapes model text, questions, ids and every other field it renders', () => {
      // Each field carries its own marker so that one unescaped site fails its own assertion and
      // no other. The model's reply differs from the question: the answer helper treats a last
      // message equal to the question as no reply, which would leave the answer cell untested.
      const hostile = (marker: string) => `<b data-x="${marker}">&'${marker}'</b>`;
      const escaped = (marker: string) =>
        `&lt;b data-x=&quot;${marker}&quot;&gt;&amp;&#39;${marker}&#39;&lt;/b&gt;`;
      const id = `exp-<${hostile('id')}>`;
      const evaluator = `Fact<${hostile('evaluator')}>`;
      type ScoreInput = Parameters<typeof createScore>[0];
      const createScoreWith = (
        overrides: Omit<ScoreInput, 'experimentId' | 'evaluator' | 'modelId' | 'datasetName'>
      ) =>
        createScore({
          experimentId: id,
          evaluator,
          modelId: hostile('model'),
          datasetName: hostile('dataset'),
          ...overrides,
        });
      const hydration = createHydration({
        details: new Map([
          [
            detailKey(id, 'ex-1'),
            {
              input: { question: hostile('question') },
              output: {
                steps: [{ type: 'tool_call', tool_id: hostile('tool') }],
                messages: [{ message: hostile('question') }, { message: hostile('answer') }],
              },
            },
          ],
        ]),
        expected: new Map([[exampleKey('ds-1', 'ex-1'), { expected: hostile('expected') }]]),
      });

      const html = renderTranscriptHtml(
        buildTranscriptReport({
          droppedExamples: 0,
          experiments: [
            experiment(id, [
              createScoreWith({ exampleId: 'ex-1', score: 1 }),
              createScoreWith({ exampleId: 'ex-1', score: 1, repetitionIndex: 1 }),
            ]),
          ],
          hydration,
          sortEvaluator: evaluator,
        })
      );

      for (const marker of [
        'answer',
        'tool',
        'model',
        'question',
        'expected',
        'id',
        'dataset',
        'evaluator',
      ]) {
        expect(html).toContain(escaped(marker));
        expect(html).not.toContain(hostile(marker));
      }
    });
    it('renders "no run" for an experiment that lacks the repetition', () => {
      const html = renderTranscriptHtml(
        buildTranscriptReport({
          droppedExamples: 0,
          experiments: [
            experiment('exp-a', [
              createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
            ]),
            experiment('exp-b', [
              createScore({
                experimentId: 'exp-b',
                exampleId: 'ex-1',
                score: 0,
                repetitionIndex: 1,
              }),
            ]),
          ],
          hydration: createHydration(),
        })
      );

      expect(html).toContain('<div class="cell"><h4>B</h4><p class="muted">no run</p></div></div>');
      // Repetition 0 has no run for B; repetition 1 has no run for A.
      expect(html.match(/<p class="muted">no run<\/p>/g)).toHaveLength(2);
      expect(html).toContain('<h3>Repetition 1</h3>');
    });

    it('prints a dash for the model and the scores when the score document carries neither', () => {
      const { model: _omitted, ...task } = createScore({
        experimentId: 'exp-a',
        exampleId: 'ex-1',
        score: 1,
      }).task;
      const doc = {
        ...createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
        task,
      } as unknown as EvaluationScoreDocument;
      doc.evaluator = { name: 'Factuality', score: null } as typeof doc.evaluator;

      const html = renderTranscriptHtml(
        buildTranscriptReport({
          droppedExamples: 0,
          experiments: [experiment('exp-a', [doc])],
          hydration: createHydration(),
        })
      );

      expect(html).toContain('<h4>A · -</h4>');
      // A missing score renders as a dash per evaluator rather than an empty block.
      expect(html).toContain('<div class="label">Scores</div><pre>Factuality: -</pre>');
    });

    it('prints a dash for the scores block of a cell that has no evaluators', () => {
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [
          experiment('exp-a', [
            createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
          ]),
        ],
        hydration: createHydration(),
      });
      // buildCell always lists an evaluator per score document; a cell without any is still a
      // valid TranscriptCell for the renderer.
      const [cell] = report.examples[0].repetitions[0].cells;
      expect(cell).toBeDefined();
      report.examples[0].repetitions[0].cells[0] = { ...cell!, scores: [] };

      const html = renderTranscriptHtml(report);

      expect(html).toContain('<div class="label">Scores</div><pre>-</pre>');
    });

    it('shows "(none)" when the question and expected answer are both empty', () => {
      const doc = createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 });
      doc.example.input = undefined;

      const html = renderTranscriptHtml(
        buildTranscriptReport({
          droppedExamples: 0,
          experiments: [experiment('exp-a', [doc])],
          hydration: createHydration(),
        })
      );

      expect(html).toContain(
        '<div class="label">Question</div><pre>(none)</pre>' +
          '<div class="label">Expected</div><pre>(none)</pre>'
      );
    });
  });

  describe('evaluator names', () => {
    const name = 'Fact <i> & "q" | x';
    const report = buildTranscriptReport({
      droppedExamples: 0,
      experiments: [
        experiment('exp-a', [
          createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1, evaluator: name }),
        ]),
        experiment('exp-b', [
          createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 0, evaluator: name }),
        ]),
      ],
      hydration: createHydration(),
    });

    it('escapes them once in html', () => {
      const html = renderTranscriptHtml(report);

      expect(html).toContain('Fact &lt;i&gt; &amp; &quot;q&quot; | x');
      expect(html).not.toContain('&amp;lt;');
      expect(html).not.toContain('&amp;amp;');
      expect(html).not.toContain('<i>');
    });

    it('escapes them in the first column of the markdown tables', () => {
      const markdown = renderTranscriptMarkdown(report);

      expect(markdown).toContain('| Fact &lt;i> &amp; "q" \\| x | 1.00 | 0.00 |');
      expect(markdown).not.toContain('<i>');
    });
  });

  describe('markdown', () => {
    it('renders the experiment that lacks a repetition as "no run" in every row', () => {
      // exp-b never ran repetition 0, so that cell is undefined.
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [
          experiment('exp-a', [
            createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
          ]),
          experiment('exp-b', [
            createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 0, repetitionIndex: 1 }),
          ]),
        ],
        hydration: createHydration(),
      });

      const markdown = renderTranscriptMarkdown(report);

      expect(report.examples[0].repetitions[0].cells.map((cell) => cell?.experimentId)).toEqual([
        'exp-a',
        undefined,
      ]);
      expect(markdown).toContain('| Model | model-x | - |');
      expect(markdown).toContain('| Answer | unavailable | no run |');
      expect(markdown).toContain('| Tools | unavailable | - |');
      expect(markdown).toContain('| Tokens (all models) | unavailable (no trace id) | - |');
      expect(markdown).toContain('| Scores | Factuality: 1.00 | - |');
    });

    it('marks a trace-sourced answer in the markdown answer cell', () => {
      const markdown = renderTranscriptMarkdown(
        buildTranscriptReport({
          droppedExamples: 0,
          experiments: [
            experiment('exp-a', [
              createScore({
                experimentId: 'exp-a',
                exampleId: 'ex-1',
                score: 1,
                traceId: 'trace-a',
              }),
            ]),
          ],
          hydration: createHydration({ traces: new Map([['trace-a', traceSummary()]]) }),
        })
      );

      expect(markdown).toContain(
        '| Answer | Answer from the trace<br><br>(answer read from the trace) |'
      );
    });

    it('prints a dash for a token count the trace reported without its counterpart', () => {
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [
          experiment('exp-a', [
            createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1, traceId: 'trace-a' }),
          ]),
        ],
        hydration: createHydration({
          traces: new Map([
            ['trace-a', traceSummary({ inputTokens: 1200, outputTokens: undefined })],
          ]),
        }),
      });

      expect(renderTranscriptMarkdown(report)).toContain(
        '| Tokens (all models) | in 1200 / out - |'
      );

      const withoutInput = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [
          experiment('exp-a', [
            createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1, traceId: 'trace-a' }),
          ]),
        ],
        hydration: createHydration({
          traces: new Map([
            ['trace-a', traceSummary({ inputTokens: undefined, outputTokens: 300 })],
          ]),
        }),
      });

      expect(renderTranscriptMarkdown(withoutInput)).toContain(
        '| Tokens (all models) | in - / out 300 |'
      );
    });

    it('escapes angle brackets and ampersands in questions and expected answers', () => {
      const hostile = '<script>alert(1)</script> & more';
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [
          experiment('exp-`a`', [
            createScore({ experimentId: 'exp-`a`', exampleId: 'ex-1', score: 1 }),
          ]),
        ],
        hydration: createHydration({
          details: new Map([
            [
              detailKey('exp-`a`', 'ex-1'),
              { input: { question: hostile }, output: { messages: [{ message: 'A' }] } },
            ],
          ]),
          expected: new Map([[exampleKey('ds-1', 'ex-1'), { expected: hostile }]]),
        }),
      });

      const markdown = renderTranscriptMarkdown(report);

      expect(markdown).not.toContain('<script>');
      expect(markdown.match(/&lt;script/g)).toHaveLength(2);
      expect(markdown).toContain('- **A**: `` exp-`a` ``');
    });

    it('shows code in an answer literally, because the answer cell is plain text, not a code span', () => {
      // GFM decodes entities in table-cell text but not inside code spans, so the answer must
      // sit in plain text for `&lt;` to render as `<`. The cell wraps the answer in no backticks;
      // were it ever moved into one, `List<String>` would show as `List&lt;String&gt;`.
      const answer = 'Returns List<String> of a && b\nsecond line with <tag>';
      const report = buildTranscriptReport({
        droppedExamples: 0,
        experiments: [
          experiment('exp-a', [
            createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1 }),
          ]),
        ],
        hydration: createHydration({
          details: new Map([[detailKey('exp-a', 'ex-1'), output(answer)]]),
        }),
      });

      const row = renderTranscriptMarkdown(report)
        .split('\n')
        .find((line) => line.startsWith('| Answer |'));

      expect(row).toBe(
        '| Answer | Returns List&lt;String> of a &amp;&amp; b<br>second line with &lt;tag> |'
      );
      expect(row).not.toContain('`');
    });

    it('renders a stable report', () => {
      const a = experiment('exp-a', [
        createScore({ experimentId: 'exp-a', exampleId: 'ex-1', score: 1, traceId: 'trace-a' }),
        createScore({ experimentId: 'exp-a', exampleId: 'ex-2', score: 0.5 }),
      ]);
      const b = experiment('exp-b', [
        createScore({ experimentId: 'exp-b', exampleId: 'ex-1', score: 0.25 }),
        createScore({ experimentId: 'exp-b', exampleId: 'ex-2', score: 0.5 }),
      ]);
      const hydration = createHydration({
        details: new Map([
          [
            detailKey('exp-a', 'ex-1'),
            output('Skill answer | with a pipe', ['skill.load', 'alerts.search']),
          ],
          [detailKey('exp-b', 'ex-1'), output('Plain answer\nsecond line')],
          [detailKey('exp-a', 'ex-2'), output('Same')],
          [detailKey('exp-b', 'ex-2'), output('Same')],
        ]),
        traces: new Map([['trace-a', traceSummary()]]),
        expected: new Map([[exampleKey('ds-1', 'ex-1'), { expected: 'Reference' }]]),
      });

      expect(
        renderTranscriptMarkdown(
          buildTranscriptReport({ droppedExamples: 0, experiments: [a, b], hydration })
        )
      ).toMatchInlineSnapshot(`
        "# Evaluation transcripts

        - **A**: \`exp-a\`
        - **B**: \`exp-b\`

        2 example(s), sorted by the largest Factuality gap between experiments.

        ## 1. Alert triage · example 1

        Factuality gap: 0.75

        **Question**

        > Full question text?

        **Expected**

        > Reference

        **Mean scores**

        | | **A** | **B** |
        | --- | --- | --- |
        | Factuality | 1.00 | 0.25 |

        ### Repetition 0

        | | **A** | **B** |
        | --- | --- | --- |
        | Model | model-x | model-x |
        | Answer | Skill answer \\\\| with a pipe | Plain answer<br>second line |
        | Tools | 1. skill.load<br>2. alerts.search | none |
        | Tokens (all models) | in 1200 / out 300 | unavailable (no trace id) |
        | Scores | Factuality: 1.00 | Factuality: 0.25 |

        ## 2. Alert triage · example 2

        Factuality gap: 0.00

        **Question**

        > Full question text?

        **Expected**

        > (none)

        **Mean scores**

        | | **A** | **B** |
        | --- | --- | --- |
        | Factuality | 0.50 | 0.50 |

        ### Repetition 0

        | | **A** | **B** |
        | --- | --- | --- |
        | Model | model-x | model-x |
        | Answer | Same | Same |
        | Tools | none | none |
        | Tokens (all models) | unavailable (no trace id) | unavailable (no trace id) |
        | Scores | Factuality: 0.50 | Factuality: 0.50 |
        "
      `);
    });
  });
});
