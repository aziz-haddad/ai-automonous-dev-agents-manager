import { RobotOutlined } from '@ant-design/icons';
import { Button, Card, Flex, Form, Input, Typography } from 'antd';
import { useState } from 'react';
import { api } from '../api';

/** The manager-token form: the whole sign-in page in private mode, a modal in the public demo. */
export function LoginForm({ onSignedIn }: { onSignedIn: () => void }) {
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);

  async function submit({ token }: { token: string }) {
    setLoading(true);
    setError(undefined);
    try {
      await api.login(token);
      onSignedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <Form layout="vertical" onFinish={submit}>
      <Form.Item
        name="token"
        label="Manager token"
        validateStatus={error ? 'error' : undefined}
        help={error}
        rules={[{ required: true, message: 'Enter the MANAGER_TOKEN' }]}
      >
        <Input.Password autoFocus />
      </Form.Item>
      <Button type="primary" htmlType="submit" block loading={loading}>
        Sign in
      </Button>
    </Form>
  );
}

export default function Login({ onSignedIn }: { onSignedIn: () => void }) {
  return (
    <Flex
      component="main"
      align="center"
      justify="center"
      style={{ minHeight: '100vh', padding: 24 }}
    >
      <Card style={{ width: 380 }}>
        <Flex vertical align="center" gap="small" style={{ marginBottom: 24 }}>
          <RobotOutlined style={{ fontSize: 36, color: 'var(--ant-color-primary)' }} />
          <Typography.Title level={1} style={{ fontSize: 22, margin: 0 }}>
            Dev Agents Manager
          </Typography.Title>
        </Flex>
        <LoginForm onSignedIn={onSignedIn} />
      </Card>
    </Flex>
  );
}
