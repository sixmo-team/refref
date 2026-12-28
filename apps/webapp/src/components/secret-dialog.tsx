import { useId } from "react";
import { CopyCredential } from "@refref/ui/components/copy-credential";
import { Button } from "@refref/ui/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@refref/ui/components/ui/dialog";
import { Input } from "@refref/ui/components/ui/input";
import { Label } from "@refref/ui/components/ui/label";

/**
 * A new secret, once, with a copy button: after a webhook endpoint is added
 * or its signing secret rotates, and after a Project client secret rotates.
 * It is open while `secret` is set.
 */
export function SecretDialog({
  secret,
  title,
  description,
  label,
  onClose,
}: {
  secret: string | null;
  title: string;
  description: string;
  label: string;
  onClose: () => void;
}) {
  const id = useId();
  return (
    // Only Done closes it: the secret does not show again.
    <Dialog open={secret !== null}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <Label htmlFor={id}>{label}</Label>
          <div className="flex items-center gap-2">
            <Input
              id={id}
              readOnly
              value={secret ?? ""}
              className="font-mono text-xs"
            />
            {secret && <CopyCredential label={label.toLowerCase()} value={secret} error="The secret was not copied" />}
          </div>
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
