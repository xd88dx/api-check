import { InboxIcon } from './icons';

interface Props {
  text: string;
}

export default function EmptyState({ text }: Props) {
  return (
    <div className="empty-state">
      <span className="empty-state-icon">
        <InboxIcon />
      </span>
      <p className="empty-state-text">{text}</p>
    </div>
  );
}