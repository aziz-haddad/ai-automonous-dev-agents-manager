import { ConfigProvider, theme } from 'antd';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Root } from './App';
import './global.css';

const container = document.getElementById('root');
if (!container) throw new Error('#root missing');

createRoot(container).render(
  <StrictMode>
    <ConfigProvider
      theme={{
        algorithm: theme.darkAlgorithm,
        cssVar: { prefix: 'ant' },
        token: { colorPrimary: '#d97757', borderRadius: 8 },
      }}
    >
      <Root />
    </ConfigProvider>
  </StrictMode>,
);
