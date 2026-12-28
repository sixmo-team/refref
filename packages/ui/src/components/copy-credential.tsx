import { useCopyToClipboard } from "@better-auth-ui/react";
import { Check, Copy } from "lucide-react";
import { toast } from "@refref/ui/components/toast";
import { Button } from "@refref/ui/components/ui/button";

export function CopyCredential({ label, value, error = `${label} was not copied` }: {
  label: string;
  value: string;
  error?: string;
}) {
  const { copied, copy } = useCopyToClipboard({
    feedbackDuration: 1500,
    onError: () => toast.error(error),
  });
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="shrink-0"
      aria-label={`Copy ${label}`}
      onClick={() => void copy(value)}
    >
      {copied ? <Check /> : <Copy />}
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}
