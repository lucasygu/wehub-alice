export type ConnectorHealthState = 'ok' | 'disabled' | 'misconfigured' | 'failed';

export interface ConnectorDoctorResult {
  connector: string;
  state: ConnectorHealthState;
  checkedAt: string;
  summary: string;
  evidence: Record<string, unknown>;
  nextStep?: string;
}

export interface VerifiableConnector {
  readonly name: string;
  doctor(): Promise<ConnectorDoctorResult>;
}

export function makeDoctorResult(
  connector: string,
  state: ConnectorHealthState,
  summary: string,
  evidence: Record<string, unknown> = {},
  nextStep?: string,
): ConnectorDoctorResult {
  return {
    connector,
    state,
    checkedAt: new Date().toISOString(),
    summary,
    evidence,
    ...(nextStep ? { nextStep } : {}),
  };
}
