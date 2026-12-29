import { Tag } from 'antd';
import type { RunStatus } from '../types';

const STATUS: Record<RunStatus, { color: string; label: string }> = {
  queued: { color: 'default', label: 'Queued' },
  running: { color: 'processing', label: 'Running' },
  awaiting_approval: { color: 'gold', label: 'Needs review' },
  completed: { color: 'success', label: 'Completed' },
  failed: { color: 'error', label: 'Failed' },
  rejected: { color: 'volcano', label: 'Rejected' },
  cancelled: { color: 'default', label: 'Cancelled' },
};

export default function StatusTag({ status, phase }: { status: RunStatus; phase?: string }) {
  const { color, label } = STATUS[status];
  return (
    <Tag color={color} variant="filled">
      {label}
      {status === 'running' && phase ? ` · ${phase}` : ''}
    </Tag>
  );
}
