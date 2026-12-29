export interface HelpArticle {
  slug: string; title: string; group: string; who: string; url: string; body: string;
}
declare const articles: HelpArticle[];
export default articles;
