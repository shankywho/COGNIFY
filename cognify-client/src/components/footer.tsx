import { Link } from "react-router-dom";
import { Button } from "./button";
import { Container } from "./container";
import { Logo } from "./logo";
import { SubHeading } from "./subheading";

const REPO = "https://github.com/shankywho/COGNIFY";

export const Footer = () => {
  const columns = [
    {
      title: "Product",
      links: [
        { title: "Pricing", href: "/pricing" },
        { title: "Playground", href: "/playground" },
        { title: "Contact", href: "/contact" },
      ],
    },
    {
      title: "Developers",
      links: [
        { title: "Documentation", href: `${REPO}/tree/main/docs`, external: true },
        { title: "GitHub", href: REPO, external: true },
        { title: "Contributing", href: `${REPO}/blob/main/CONTRIBUTING.md`, external: true },
      ],
    },
  ];

  const linkClass = "text-footer-link my-1.5 text-sm font-medium hover:text-brand transition-colors duration-150";

  return (
    <Container>
      <div className="grid grid-cols-1 px-4 py-20 sm:grid-cols-2 md:grid-cols-4 gap-y-10 md:gap-y-8">
        <div className="col-span-1 sm:col-span-2">
          <Logo />
          <SubHeading as="p" className="mt-4 max-w-xs text-left">
            Durable AI workflow engine with step-level replay and live tracing.
          </SubHeading>
          <Button as="a" href="/sign-up" className="mt-4">Start building</Button>
        </div>

        {columns.map((column) => (
          <div key={column.title} className="col-span-1 flex flex-col gap-2">
            <p className="text-sm font-medium text-gray-600 dark:text-neutral-400">{column.title}</p>
            {column.links.map((item) =>
              "external" in item ? (
                <a key={item.title} href={item.href} target="_blank" rel="noreferrer" className={linkClass}>
                  {item.title}
                </a>
              ) : (
                <Link key={item.title} to={item.href} className={linkClass}>
                  {item.title}
                </Link>
              )
            )}
          </div>
        ))}
      </div>

      <div className="my-4 flex flex-col items-center justify-between px-4 pt-8 md:flex-row border-t border-gray-200/50 dark:border-neutral-800/40">
        <p className="text-footer-link text-sm dark:text-neutral-500">
          © 2026 Cognify. Open source.
        </p>
      </div>
    </Container>
  );
};
