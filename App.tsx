import { createBrowserRouter, RouterProvider, Navigate } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import { JobProvider } from './context/JobContext';
import Layout from './components/Layout/Layout';
import Upload from './pages/Upload';
import Dashboard from './pages/Dashboard';
import Requirements from './pages/Requirements';
import GoNoGo from './pages/GoNoGo';
import PastPerformance from './pages/PastPerformance';
import CompanyProfile from './pages/CompanyProfile';

const router = createBrowserRouter([
  {
    path: '/',
    element: (
      <JobProvider>
        <Layout />
      </JobProvider>
    ),
    children: [
      { index: true, element: <Navigate to="/upload" replace /> },
      { path: 'upload', element: <Upload /> },
      { path: 'dashboard/:jobId', element: <Dashboard /> },
      { path: 'requirements/:jobId', element: <Requirements /> },
      { path: 'gonogo/:jobId', element: <GoNoGo /> },
      { path: 'past-performance', element: <PastPerformance /> },
      { path: 'profile', element: <CompanyProfile /> },
    ],
  },
]);

export default function App() {
  return (
    <>
      <RouterProvider router={router} />
      <Toaster
        position="bottom-right"
        toastOptions={{
          style: {
            background: '#1a1d27',
            color: '#e2e8f0',
            border: '1px solid #2e3251',
            fontSize: 13,
          },
          success: { iconTheme: { primary: '#22c55e', secondary: '#1a1d27' } },
          error: { iconTheme: { primary: '#ef4444', secondary: '#1a1d27' } },
        }}
      />
    </>
  );
}
