/** A variable as the API shows it. A secret's value is always the mask: the real text never leaves the server. */
export type VariableDto = {
  id: string;
  key: string;
  value: string;
  isSecret: boolean;
};

export type EnvironmentDto = {
  id: string;
  name: string;
  variables: VariableDto[];
  createdAt: string;
  updatedAt: string;
};

export type EnvironmentSummaryDto = {
  id: string;
  name: string;
  variableCount: number;
  updatedAt: string;
};
