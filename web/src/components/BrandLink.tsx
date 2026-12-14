import { Link } from "react-router-dom";

export function AuthHeader({ title }: { title: string }) {
  return (
    <header className="flex items-center gap-3">
      <img src="/favicon.svg" alt="botnote" className="size-9" />
      <h1 className="text-xl font-semibold text-kumo-default">{title}</h1>
    </header>
  );
}

export function BrandLink() {
  return (
    <Link to="/" className="flex items-center gap-2 text-kumo-default hover:opacity-90">
      <img src="/favicon.svg" alt="" aria-hidden="true" className="size-5" />
      <span className="text-sm font-semibold tracking-tight">botnote</span>
    </Link>
  );
}
