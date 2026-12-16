import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Benri UI error:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="empty-state" style={{ height: '100vh' }}>
          <h2>Something went wrong in the UI</h2>
          <p className="mono" style={{ color: 'var(--red)', fontSize: 12 }}>
            {this.state.error.message}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => this.setState({ error: null })}
          >
            Recover UI
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
