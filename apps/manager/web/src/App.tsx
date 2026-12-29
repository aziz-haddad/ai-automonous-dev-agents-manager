import { PlusOutlined, RobotOutlined } from '@ant-design/icons';
import {
  Alert,
  App as AntApp,
  Badge,
  Button,
  Card,
  Col,
  Drawer,
  Flex,
  Layout,
  Modal,
  Row,
  Space,
  Statistic,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, UnauthorizedError } from './api';
import Login, { LoginForm } from './components/Login';
import NewRunForm from './components/NewRunForm';
import RunDetail from './components/RunDetail';
import StatusTag from './components/StatusTag';
import type { Run, ServerInfo } from './types';
import { useLiveRuns } from './useLiveRuns';

/** Signing in or out changes who we are (admin or visitor), so start the page fresh. */
const restart = () => window.location.reload();

export default function App() {
  const [info, setInfo] = useState<ServerInfo>();
  const [needsLogin, setNeedsLogin] = useState(false);
  const [adminLogin, setAdminLogin] = useState(false);
  const [creating, setCreating] = useState<{ from?: Run } | null>(null);
  const [selectedId, setSelectedId] = useState<string>();

  // /api/info runs first: in the public demo it also creates the visitor session cookie,
  // which the live stream then uses.
  const loadInfo = useCallback(async () => {
    try {
      setInfo(await api.info());
    } catch (err) {
      if (err instanceof UnauthorizedError) setNeedsLogin(true);
    }
  }, []);
  useEffect(() => {
    void loadInfo();
  }, [loadInfo]);

  const { runs, unauthorized, subscribe } = useLiveRuns(Boolean(info));
  useEffect(() => {
    if (unauthorized) setNeedsLogin(true);
  }, [unauthorized]);

  const counts = useMemo(() => {
    const own = runs.filter((r) => r.access === 'owner');
    const by = (s: Run['status'][]) => own.filter((r) => s.includes(r.status)).length;
    return {
      running: by(['running']),
      queued: by(['queued']),
      review: by(['awaiting_approval']),
      done: by(['completed']),
      failed: by(['failed', 'rejected', 'cancelled']),
      cost: own.reduce((sum, r) => sum + r.costUsd, 0),
    };
  }, [runs]);

  if (needsLogin) return <Login onSignedIn={restart} />;

  const demo = info?.mode === 'demo';
  const admin = info?.role === 'admin';
  const selected = runs.find((r) => r.id === selectedId);

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Layout.Header style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <RobotOutlined style={{ fontSize: 22, color: 'var(--ant-color-primary)' }} />
        <Typography.Title level={1} style={{ margin: 0, fontSize: 20, flex: 1 }}>
          Dev Agents Manager
        </Typography.Title>
        {info && (
          <Typography.Text type="secondary">
            {info.defaults.model} · {info.concurrency.active}/{info.concurrency.max} slots busy
          </Typography.Text>
        )}
        {demo && !admin && (
          <Button type="text" onClick={() => setAdminLogin(true)}>
            Admin sign in
          </Button>
        )}
        {admin && (
          <Button onClick={() => void api.logout().finally(restart)}>
            {demo ? 'Leave admin' : 'Sign out'}
          </Button>
        )}
      </Layout.Header>
      <Layout.Content style={{ padding: 24, maxWidth: 1400, width: '100%', margin: '0 auto' }}>
        <Flex vertical gap="large">
          {demo && !admin && info?.limits && (
            <Alert
              type="info"
              showIcon
              title="Public demo"
              description={
                <>
                  Start an agent on a GitHub repository you can push to, with your own Claude API
                  key and GitHub token. Keys stay in server memory for that run only and are never
                  stored. You see only your own runs, plus showcase runs (read-only) that show a
                  finished example. Limits: one agent at a time, {info.limits.runsPerHour} per hour,{' '}
                  {info.limits.maxRunMinutes} minutes per run.
                </>
              }
            />
          )}

          <Row gutter={[16, 16]}>
            {[
              { title: 'Running', value: counts.running },
              { title: 'Queued', value: counts.queued },
              { title: 'Needs review', value: counts.review },
              { title: 'PRs opened', value: counts.done },
              { title: 'Failed / stopped', value: counts.failed },
              { title: 'Claude spend', value: counts.cost, precision: 2, prefix: '$' },
            ].map((s) => (
              <Col key={s.title} xs={12} md={8} xl={4}>
                <Card size="small">
                  <Statistic {...s} />
                </Card>
              </Col>
            ))}
          </Row>

          <Card
            title={demo && !admin ? 'Your agents and showcase runs' : 'Agents'}
            extra={
              <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreating({})}>
                New agent
              </Button>
            }
          >
            <Table<Run>
              rowKey="id"
              dataSource={runs}
              pagination={{ pageSize: 20, hideOnSinglePage: true }}
              onRow={(run) => ({
                onClick: () => setSelectedId(run.id),
                style: { cursor: 'pointer' },
              })}
              locale={{ emptyText: 'No agents yet. Start one with “New agent”.' }}
              columns={[
                {
                  title: 'Task',
                  dataIndex: 'title',
                  render: (title: string, run) => (
                    <Space orientation="vertical" size={0}>
                      <Space size="small">
                        <Typography.Text strong>{title}</Typography.Text>
                        {run.showcase && <Tag color="purple">Showcase</Tag>}
                      </Space>
                      <Typography.Text type="secondary">
                        {run.input.task.kind === 'jira' ? 'Jira' : 'Spec'} · {run.repo}
                      </Typography.Text>
                    </Space>
                  ),
                },
                {
                  title: 'Status',
                  dataIndex: 'status',
                  width: 200,
                  render: (_: unknown, run) =>
                    run.status === 'awaiting_approval' && run.access === 'owner' ? (
                      <Badge dot>
                        <StatusTag status={run.status} />
                      </Badge>
                    ) : (
                      <StatusTag status={run.status} phase={run.phase} />
                    ),
                },
                {
                  title: 'Pull request',
                  dataIndex: 'prUrl',
                  width: 140,
                  render: (url?: string) =>
                    url ? (
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                      >
                        #{url.split('/').pop()}
                      </a>
                    ) : (
                      '—'
                    ),
                },
                {
                  title: 'Cost',
                  dataIndex: 'costUsd',
                  width: 90,
                  align: 'right',
                  render: (c: number) => `$${c.toFixed(2)}`,
                },
                {
                  title: 'Started',
                  dataIndex: 'createdAt',
                  width: 180,
                  render: (d: string) => (
                    <Tooltip title={new Date(d).toLocaleString()}>
                      {new Date(d).toLocaleString(undefined, {
                        month: 'short',
                        day: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit',
                      })}
                    </Tooltip>
                  ),
                },
              ]}
            />
          </Card>
        </Flex>
      </Layout.Content>

      <Drawer
        title={creating?.from ? 'Run again' : 'New agent'}
        size={560}
        open={Boolean(creating)}
        onClose={() => setCreating(null)}
        destroyOnHidden
      >
        <NewRunForm
          info={info}
          initial={creating?.from}
          onCreated={(run) => {
            setCreating(null);
            setSelectedId(run.id);
          }}
        />
      </Drawer>

      <Drawer
        title={selected?.title}
        size={820}
        open={Boolean(selected)}
        onClose={() => setSelectedId(undefined)}
      >
        {selected && (
          <RunDetail
            run={selected}
            isAdmin={admin}
            subscribe={subscribe}
            onRunAgain={(run) => {
              setSelectedId(undefined);
              setCreating({ from: run });
            }}
          />
        )}
      </Drawer>

      <Modal
        title="Admin sign in"
        open={adminLogin}
        onCancel={() => setAdminLogin(false)}
        footer={null}
        destroyOnHidden
      >
        <LoginForm onSignedIn={restart} />
      </Modal>
    </Layout>
  );
}

export function Root() {
  return (
    <AntApp>
      <App />
    </AntApp>
  );
}
