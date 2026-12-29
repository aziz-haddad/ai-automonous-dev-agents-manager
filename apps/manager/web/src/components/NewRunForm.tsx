import {
  Alert,
  App,
  Button,
  Divider,
  Form,
  Input,
  InputNumber,
  Radio,
  Segmented,
  Select,
  Space,
  Switch,
} from 'antd';
import { useState } from 'react';
import { api } from '../api';
import type { Run, ServerInfo } from '../types';

interface Values {
  repo: string;
  taskKind: 'jira' | 'text';
  issue?: string;
  text?: string;
  anthropicApiKey?: string;
  githubToken?: string;
  jiraEmail?: string;
  jiraApiToken?: string;
  jiraBaseUrl?: string;
  baseBranch?: string;
  checks?: string[];
  onCheckFailure: 'draft' | 'block';
  requireApproval: boolean;
  draftPr: boolean;
  dryRun: boolean;
  maxFixAttempts: number;
}

function secretRule(hasDefault: boolean, label: string) {
  return hasDefault
    ? []
    : [{ required: true, message: `${label} is required (no server default)` }];
}

function hint(hasDefault: boolean) {
  return hasDefault ? 'Optional: the server has a default' : 'Required';
}

function fromRun(run?: Run): Partial<Values> {
  if (!run) return {};
  const { task, options = {} } = run.input;
  return {
    repo: run.input.repo,
    taskKind: task.kind,
    issue: task.kind === 'jira' ? task.issue : undefined,
    text: task.kind === 'text' ? task.text : undefined,
    ...options,
  };
}

export default function NewRunForm({
  info,
  initial,
  onCreated,
}: {
  info?: ServerInfo;
  /** Pre-fill from an earlier run ("Run again"). Keys are never pre-filled. */
  initial?: Run;
  onCreated: (run: Run) => void;
}) {
  const [form] = Form.useForm<Values>();
  const { message } = App.useApp();
  const [submitting, setSubmitting] = useState(false);
  const taskKind = Form.useWatch('taskKind', form) ?? 'jira';
  const defaults = info?.defaults ?? { anthropic: false, github: false, jira: false, model: '' };

  async function submit(values: Values) {
    setSubmitting(true);
    try {
      const { run } = await api.create({
        repo: values.repo,
        task:
          values.taskKind === 'jira'
            ? { kind: 'jira', issue: values.issue ?? '' }
            : { kind: 'text', text: values.text ?? '' },
        access: {
          anthropicApiKey: values.anthropicApiKey,
          githubToken: values.githubToken,
          jiraEmail: values.jiraEmail,
          jiraApiToken: values.jiraApiToken,
          jiraBaseUrl: values.jiraBaseUrl,
        },
        options: {
          baseBranch: values.baseBranch,
          checks: values.checks?.length ? values.checks : undefined,
          onCheckFailure: values.onCheckFailure,
          requireApproval: values.requireApproval,
          draftPr: values.draftPr,
          dryRun: values.dryRun,
          maxFixAttempts: values.maxFixAttempts,
        },
      });
      message.success('Agent started');
      form.resetFields();
      onCreated(run);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Form<Values>
      form={form}
      layout="vertical"
      onFinish={submit}
      requiredMark="optional"
      initialValues={{
        taskKind: 'jira',
        onCheckFailure: 'draft',
        requireApproval: true,
        draftPr: false,
        dryRun: false,
        maxFixAttempts: 2,
        ...fromRun(initial),
      }}
    >
      <Divider titlePlacement="start" plain>
        Repository
      </Divider>
      <Form.Item
        name="repo"
        label="GitHub repository"
        rules={[{ required: true, message: 'Which repo should the agent work on?' }]}
        extra="owner/name or https://github.com/owner/name"
      >
        <Input placeholder="acme/web-app" autoComplete="off" />
      </Form.Item>
      <Form.Item
        name="baseBranch"
        label="Base branch"
        extra="Defaults to the repo's default branch"
      >
        <Input placeholder="main" autoComplete="off" />
      </Form.Item>

      <Divider titlePlacement="start" plain>
        Task
      </Divider>
      <Form.Item name="taskKind">
        <Segmented
          block
          options={[
            { label: 'Jira issue', value: 'jira' },
            { label: 'Text specification', value: 'text' },
          ]}
        />
      </Form.Item>
      {taskKind === 'jira' ? (
        <Form.Item
          name="issue"
          label="Jira issue link or key"
          rules={[{ required: true, message: 'Paste the issue URL or key' }]}
        >
          <Input placeholder="https://acme.atlassian.net/browse/WEB-42" autoComplete="off" />
        </Form.Item>
      ) : (
        <Form.Item
          name="text"
          label="Specification"
          rules={[{ required: true, min: 10, message: 'Describe the task (10+ characters)' }]}
          extra="Markdown. The first line becomes the title."
        >
          <Input.TextArea
            rows={8}
            placeholder={'# Add a dark mode toggle\n\nAcceptance criteria:\n- …'}
          />
        </Form.Item>
      )}

      <Divider titlePlacement="start" plain>
        Access
      </Divider>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        title="Keys are kept in server memory for this run only: never stored in the database, the checkpoints, or the repo."
      />
      <Form.Item
        name="anthropicApiKey"
        label="Claude API key"
        extra={hint(defaults.anthropic)}
        rules={secretRule(defaults.anthropic, 'A Claude API key')}
      >
        <Input.Password placeholder="sk-ant-…" autoComplete="off" />
      </Form.Item>
      <Form.Item
        name="githubToken"
        label="GitHub token"
        extra={`${hint(defaults.github)} · needs Contents and Pull requests write on the repo`}
        rules={secretRule(defaults.github, 'A GitHub token')}
      >
        <Input.Password placeholder="github_pat_…" autoComplete="off" />
      </Form.Item>
      {taskKind === 'jira' && (
        <Space.Compact block>
          <Form.Item
            name="jiraEmail"
            label="Jira email"
            style={{ flex: 1 }}
            extra={hint(defaults.jira)}
            rules={secretRule(defaults.jira, 'Jira email')}
          >
            <Input placeholder="you@company.com" autoComplete="off" />
          </Form.Item>
          <Form.Item
            name="jiraApiToken"
            label="Jira API token"
            style={{ flex: 1 }}
            rules={secretRule(defaults.jira, 'Jira API token')}
          >
            <Input.Password autoComplete="off" />
          </Form.Item>
        </Space.Compact>
      )}

      <Divider titlePlacement="start" plain>
        Validation &amp; review
      </Divider>
      <Form.Item
        name="checks"
        label="Checks run before push"
        extra="Leave empty to detect them from the repo (install, lint, typecheck, test)"
      >
        <Select mode="tags" placeholder="auto-detect" open={false} suffixIcon={null} />
      </Form.Item>
      <Form.Item name="onCheckFailure" label="If checks still fail after the fix attempts">
        <Radio.Group
          options={[
            { label: 'Open a draft PR', value: 'draft' },
            { label: "Don't push", value: 'block' },
          ]}
        />
      </Form.Item>
      <Form.Item name="maxFixAttempts" label="Fix attempts">
        <InputNumber min={0} max={5} />
      </Form.Item>
      <Space size="large" wrap>
        <Form.Item
          name="requireApproval"
          label="Human approval before push"
          valuePropName="checked"
        >
          <Switch />
        </Form.Item>
        <Form.Item name="draftPr" label="Draft PR" valuePropName="checked">
          <Switch />
        </Form.Item>
        <Form.Item name="dryRun" label="Dry run (no push)" valuePropName="checked">
          <Switch />
        </Form.Item>
      </Space>

      <Button type="primary" htmlType="submit" block size="large" loading={submitting}>
        Start agent
      </Button>
    </Form>
  );
}
