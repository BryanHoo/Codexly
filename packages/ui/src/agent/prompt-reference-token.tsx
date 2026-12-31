import { Box } from "lucide-react";

export const promptReferenceTokenClassName =
  "inline-flex max-w-full items-center gap-1 rounded-control px-0.5 align-text-bottom text-sm leading-5 font-medium text-brand";

export function MessageSkills({
  skills,
  label,
}: {
  skills: readonly { name: string }[];
  label: string;
}) {
  return (
    <span className="inline" aria-label={label}>
      {skills.map(({ name }) => (
        <span
          key={name}
          className={`${promptReferenceTokenClassName} relative top-1 me-1.5 bg-raised px-2 text-body leading-6`}
          data-message-skill={name}
          data-skill-token=""
        >
          <Box aria-hidden="true" className="size-4 shrink-0" />
          <span className="truncate">{`$${name}`}</span>
        </span>
      ))}
    </span>
  );
}
