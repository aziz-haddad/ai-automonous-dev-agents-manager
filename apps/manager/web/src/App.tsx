import { PlusOutlined, RobotOutlined } from '@ant-design/icons';
import {
  App as AntApp,
  Badge,
  Button,
  Card,
  Col,
  Drawer,
  Flex,
  Layout,
  Row,
  Space,
  Statistic,
  Table,
  Tooltip,
  Typography,
} from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { api } from './api';
import Login from './components/Login';
import NewRunForm from './components/NewRunForm';
import RunDetail from './components/RunDetail';
import StatusTag from './components/StatusTag';
import type { Run, ServerInfo } from './types';
import { useLiveRuns } from './useLiveRuns';

export default function App() {
  const [signedIn, setSignedIn] = useState(true);
  const { runs, unauthorized, reload, subscribe } = useLiveRuns(signedIn);
  const [info, setInfo] = useState<ServerInfo>();
  const [creating, setCreating] = useState<{ from?: Run } | null>(null);
  const [selectedId, setSelectedId] = useState<string>();

  useEffect(() => {
    if (unauthorized) setSignedIn(false);
  }, [unauthorized]);

  useEffect(() => {
    if (signedIn) void api.info().then(setInfo, () => {});
  }, [signedIn]);

  const counts = useMemo(() => {
    const by = (s: Run['status'][]) => runs.filter((r) => s.includes(r.status)).length;
    return {
      running: by(['running']),
      queued: by(['queued']),
      review: by(['awaiting_approval']),
      done: by(['completed']),
      failed: by(['failed', 'rejected', 'cancelled']),
      cost: runs.reduce((sum, r) => sum + r.costUsd, 0),
    };
  }, [runs]);

  const selected = runs.find((r) => r.id === selectedId);

  if (!signedIn) {
    return (
      <Login
        onSignedIn={() => {
          setSignedIn(true);
          void reload();
        }}
      />
    );
  }

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Layout.Header style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <RobotOutlined style={{ fontSize: 22, color: 'var(--ant-color-primary)' }} />
        <Typography.Title level={1} style={{ margin: 0, fontSize: 20, flex: 1 }}>
          Dev Agents Manager
        </Typography.Title>
        {info && (
          <Typography.Text type="secondary">
            {info.defaults.model} · {counts.running}/{info.concurrency.max} slots busy
          </Typography.Text>
        )}
        <Button
          onClick={() => {
            void api.logout().finally(() => setSignedIn(false));
          }}
        >
          Sign out
        </Button>
      </Layout.Header>
      <Layout.Content style={{ padding: 24, maxWidth: 1400, width: '100%', margin: '0 auto' }}>
        <Flex vertical gap="large">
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
            title="Agents"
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
                      <Typography.Text strong>{title}</Typography.Text>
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
                    run.status === 'awaiting_approval' ? (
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
                      {new Date(d).toLocaleString()}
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
            subscribe={subscribe}
            onRunAgain={(run) => {
              setSelectedId(undefined);
              setCreating({ from: run });
            }}
          />
        )}
      </Drawer>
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
