import {
  Alert,
  App,
  Button,
  Descriptions,
  Empty,
  Flex,
  Input,
  Space,
  Steps,
  Switch,
  Tag,
  Typography,
} from 'antd';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { Run, RunEvent } from '../types';
import styles from './RunDetail.module.css';
import StatusTag from './StatusTag';

const PHASES = ['ingest', 'workspace', 'plan', 'implement', 'validate', 'review', 'publish'];
const PHASE_LABELS: Record<string, string> = {
  ingest: 'Ticket',
  workspace: 'Clone',
  plan: 'Plan',
  implement: 'Claude Code',
  validate: 'Checks',
  review: 'Review',
  publish: 'PR',
};

function stepStatus(run: Run): 'process' | 'finish' | 'error' | 'wait' {
  if (run.status === 'completed') return 'finish';
  if (run.status === 'failed' || run.status === 'rejected' || run.status === 'cancelled')
    return 'error';
  if (run.status === 'queued') return 'wait';
  return 'process';
}

export default function RunDetail({
  run,
  isAdmin = false,
  subscribe,
  onRunAgain,
}: {
  run: Run;
  isAdmin?: boolean;
  subscribe: (listener: (event: RunEvent) => void) => () => void;
  onRunAgain: (run: Run) => void;
}) {
  const { message } = App.useApp();
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const logEnd = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    setEvents([]);
    void api.run(run.id).then((d) => alive && setEvents(d.events));
    const unsubscribe = subscribe((event) => {
      if (event.runId === run.id) {
        setEvents((prev) => (prev.some((e) => e.id === event.id) ? prev : [...prev, event]));
      }
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [run.id, subscribe]);

  // Follow the log as new events arrive.
  const eventCount = events.length;
  useEffect(() => {
    if (eventCount > 0) logEnd.current?.scrollIntoView({ block: 'end' });
  }, [eventCount]);

  async function act(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    try {
      await action();
      message.success(done);
      setComment('');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const current = Math.max(0, PHASES.indexOf(run.phase ?? 'ingest'));
  const active =
    run.status === 'running' || run.status === 'queued' || run.status === 'awaiting_approval';
  // Showcase runs are read-only for visitors; the server enforces this too.
  const canAct = run.access === 'owner';

  return (
    <Flex vertical gap="large">
      <Steps
        size="small"
        current={current}
        status={stepStatus(run)}
        items={PHASES.map((p) => ({ title: PHASE_LABELS[p] }))}
      />

      <Descriptions size="small" column={2} bordered>
        <Descriptions.Item label="Status">
          <StatusTag status={run.status} phase={run.phase} />
        </Descriptions.Item>
        <Descriptions.Item label="Repository">
          <a href={`https://github.com/${run.repo}`} target="_blank" rel="noreferrer">
            {run.repo}
          </a>
        </Descriptions.Item>
        <Descriptions.Item label="Branch">{run.branch ?? '—'}</Descriptions.Item>
        <Descriptions.Item label="Pull request">
          {run.prUrl ? (
            <a href={run.prUrl} target="_blank" rel="noreferrer">
              {run.prUrl.split('/').slice(-2).join(' #')}
            </a>
          ) : (
            '—'
          )}
        </Descriptions.Item>
        <Descriptions.Item label="Claude turns">{run.turns}</Descriptions.Item>
        <Descriptions.Item label="Cost (est.)">${run.costUsd.toFixed(2)}</Descriptions.Item>
      </Descriptions>

      {run.error && <Alert type="error" showIcon title={run.error} />}

      {run.status === 'awaiting_approval' && run.review && (
        <Alert
          type="warning"
          title="Review before push"
          description={
            <Flex vertical gap="small">
              {run.review.checks && run.review.checks.length > 0 && (
                <Space wrap>
                  {run.review.checks.map((c) => (
                    <Tag key={c.name} color={c.passed ? 'success' : 'error'}>
                      {c.passed ? '✓' : '✗'} {c.name}
                    </Tag>
                  ))}
                </Space>
              )}
              <pre className={styles.diff}>{run.review.diffStat || 'No diff'}</pre>
              <Typography.Paragraph className={styles.summary}>
                {run.review.summary}
              </Typography.Paragraph>
              {!canAct && (
                <Typography.Text type="secondary">
                  Read-only showcase run: only its owner can review it.
                </Typography.Text>
              )}
              {canAct && (
                <>
                  <Input.TextArea
                    rows={3}
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    placeholder="Optional feedback. Required to request changes."
                    aria-label="Review feedback"
                  />
                  <Space wrap>
                    <Button
                      type="primary"
                      loading={busy}
                      onClick={() =>
                        act(() => api.decide(run.id, { action: 'approve' }), 'Approved: pushing')
                      }
                    >
                      Approve &amp; open PR
                    </Button>
                    <Button
                      loading={busy}
                      disabled={comment.trim().length < 3}
                      onClick={() =>
                        act(
                          () => api.decide(run.id, { action: 'revise', comment }),
                          'Sent back to Claude',
                        )
                      }
                    >
                      Request changes
                    </Button>
                    <Button
                      danger
                      loading={busy}
                      onClick={() =>
                        act(
                          () =>
                            api.decide(run.id, { action: 'reject', comment: comment || undefined }),
                          'Rejected',
                        )
                      }
                    >
                      Reject
                    </Button>
                  </Space>
                </>
              )}
            </Flex>
          }
        />
      )}

      {run.showcase && !canAct && (
        <Alert
          type="info"
          showIcon
          title="Showcase run: a finished example you can explore (read-only)."
        />
      )}

      <Space wrap>
        {isAdmin && (
          <Space size="small">
            <Switch
              checked={run.showcase}
              onChange={(showcase) =>
                act(
                  () => api.setShowcase(run.id, showcase),
                  showcase ? 'Now visible to all visitors' : 'Hidden from visitors',
                )
              }
              aria-label="Show as showcase"
            />
            <Typography.Text>Showcase to visitors</Typography.Text>
          </Space>
        )}
        {active && canAct && (
          <Button danger onClick={() => act(() => api.cancel(run.id), 'Cancelled')} loading={busy}>
            Cancel run
          </Button>
        )}
        {!active && <Button onClick={() => onRunAgain(run)}>Run again</Button>}
      </Space>

      <div>
        <Typography.Title level={5}>Activity</Typography.Title>
        <div className={styles.console} role="log" aria-live="polite">
          {events.length === 0 && <Empty description="Waiting for the agent…" />}
          {events.map((e) => (
            <div key={e.id} className={`${styles.line} ${styles[e.type]}`}>
              <span className={styles.time}>{new Date(e.at).toLocaleTimeString()}</span>
              <span className={styles.text}>{e.message}</span>
            </div>
          ))}
          <div ref={logEnd} />
        </div>
      </div>
    </Flex>
  );
}
