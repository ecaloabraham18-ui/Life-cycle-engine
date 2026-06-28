import {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  type ReactNode,
} from 'react';
import { getJobStatus, type JobStatus } from '../lib/api';

const LS_KEY = 'uptopflow_job_id';

export interface JobContextValue {
  jobId: string | null;
  status: JobStatus | 'uploading' | null;
  error: string | null;
  /** Called immediately when the user submits the upload form (before API responds). */
  markUploading: () => void;
  /** Called with the jobId returned by POST /api/upload. Starts polling. */
  setJob: (jobId: string) => void;
  /** Clears stored job and stops polling. */
  clearJob: () => void;
}

const JobContext = createContext<JobContextValue | null>(null);

export function JobProvider({ children }: { children: ReactNode }) {
  const [jobId, setJobId] = useState<string | null>(
    () => localStorage.getItem(LS_KEY),
  );
  const [status, setStatus] = useState<JobStatus | 'uploading' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  // On mount: if we restored a jobId from localStorage, immediately poll once
  // to get the current status (the API may have the job in memory or return 404).
  useEffect(() => {
    if (!jobId) return;
    let cancelled = false;

    getJobStatus(jobId)
      .then(({ status: s, error: e }) => {
        if (cancelled) return;
        setStatus(s);
        if (e) setError(e);
        // If the job is still running, kick off the interval poller.
        if (s !== 'complete' && s !== 'error') {
          startIntervalPoll(jobId);
        }
      })
      .catch(() => {
        // If the API doesn't know this job (server restarted), clear it silently.
        if (!cancelled) clearJob();
      });

    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // run once on mount only

  function startIntervalPoll(jid: string) {
    stopPolling();
    pollRef.current = setInterval(async () => {
      try {
        const { status: s, error: e } = await getJobStatus(jid);
        setStatus(s);
        if (e) setError(e);
        if (s === 'complete' || s === 'error') stopPolling();
      } catch {
        /* network blip — keep polling */
      }
    }, 2000);
  }

  function markUploading() {
    setStatus('uploading');
    setError(null);
  }

  function setJob(jid: string) {
    localStorage.setItem(LS_KEY, jid);
    setJobId(jid);
    setStatus('rendering');
    setError(null);
    startIntervalPoll(jid);
  }

  function clearJob() {
    stopPolling();
    localStorage.removeItem(LS_KEY);
    setJobId(null);
    setStatus(null);
    setError(null);
  }

  return (
    <JobContext.Provider value={{ jobId, status, error, markUploading, setJob, clearJob }}>
      {children}
    </JobContext.Provider>
  );
}

export function useJob(): JobContextValue {
  const ctx = useContext(JobContext);
  if (!ctx) throw new Error('useJob must be used inside <JobProvider>');
  return ctx;
}
