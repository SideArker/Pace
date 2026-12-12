type AuxiliaryOptions = {
  handleRemote: (text: string) => Promise<void>;
};

export function createAuxiliaryActions({ handleRemote }: AuxiliaryOptions) {
  return { handleRemote };
}
