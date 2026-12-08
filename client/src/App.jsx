import React from 'react';
import { Routes, Route, Navigate, Outlet } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { useAuth } from './context/AuthContext';
import { useDevice } from './context/DeviceContext';
import { TransferProvider } from './context/TransferContext';
import { NotPairedNotice, PhoneOnly } from './components/EncryptionBadge';
import { Sidebar } from './components/Sidebar';
import { Toaster } from './components/ui';
import './App.css';

import LoginPage from './pages/LoginPage';
import DashboardPage from './pages/DashboardPage';
import MirrorPage from './pages/MirrorPage';
import CameraPage from './pages/CameraPage';
import FilesPage from './pages/FilesPage';
import LocationPage from './pages/LocationPage';
import McpTestPage from './pages/McpTestPage';

function ProtectedLayout() {
  const { isAuthenticated, loading } = useAuth();

  if (loading) {
    return <div style={{ display: 'grid', height: '100dvh', placeItems: 'center' }}><Loader2 size={24} className="spin" /></div>;
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  return (
    <TransferProvider>
      <div className="app">
        <Sidebar />
        <main className="main">
          <NotPairedNotice />
          <Outlet />
        </main>
        <Toaster />
      </div>
    </TransferProvider>
  );
}

export default function App() {
  // Keyed by device: switching phones remounts these pages, so no stream
  // state, frame, or pending command carries over to the other phone.
  const { selectedDeviceId } = useDevice();
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />

      <Route element={<ProtectedLayout />}>
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/mirror" element={<PhoneOnly><MirrorPage key={selectedDeviceId} /></PhoneOnly>} />
        <Route path="/camera" element={<PhoneOnly><CameraPage key={selectedDeviceId} /></PhoneOnly>} />
        <Route path="/files" element={<FilesPage key={selectedDeviceId} />} />
        <Route path="/location" element={<PhoneOnly><LocationPage key={selectedDeviceId} /></PhoneOnly>} />
        <Route path="/mcp-test" element={<McpTestPage />} />
      </Route>

      {/* Fallback to dashboard */}
      <Route path="*" element={<Navigate to="/dashboard" replace />} />
    </Routes>
  );
}
