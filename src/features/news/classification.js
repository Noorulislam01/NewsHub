import { CATEGORIES, RULES, NATIONAL } from './newsSources.js';

export function classifyArticle(a){
  const labels=Array.isArray(a.rssCats)?a.rssCats:(a.rssCats?[String(a.rssCats)]:[]);
  const normalize=s=>String(s).toLowerCase().replace(/&/g,' and ').replace(/[^a-z0-9]+/g,' ').trim().replace(/\s+/g,' ');
  const normalizedLabels=labels.map(normalize).filter(Boolean);
  const publisherText=labels.join(' '),publisherHits=[];
  const aliases={
    'National':['india','indian','domestic','nation'],
    'International':['world','global','foreign affairs','overseas'],
    'Politics':['political'],
    'Opinion':['editorial','op-ed','op ed','commentary','column','columns','viewpoint','perspective'],
    'Explained':['explainer','explainers'],
    'Business':['business news','finance','financial'],
    'Economy':['economic','economics'],
    'Technology':['tech','gadgets'],
    'Artificial Intelligence':['ai','machine learning'],
    'Science':['scientific'],
    'Education':['educational'],
    'Sports':['sport'],
    'Entertainment':['movies','film','television','tv'],
    'Health':['healthcare','medicine'],
    'Muslims':['muslim','islam','islamic','muslim affairs','islamic affairs'],
    'Lifestyle':['life style','fashion','travel'],
    'Environment':['climate','weather','nature'],
    'Crime':['law enforcement'],
    'Government & Policies':['government','policy','policies'],
    'Startups':['startup','entrepreneurship'],
    'Automobile':['automobile','automotive','cars','motoring'],
    'Agriculture':['farming','farm']
  };
  for(const category of CATEGORIES){
    if(category==='All News')continue;
    const names=[category,...(aliases[category]||[])].map(normalize);
    if(normalizedLabels.some(label=>names.includes(label)))publisherHits.push(category);
  }
  // Handle descriptive publisher labels such as "AI & Technology" or "World Politics".
  if(publisherText){
    for(const[k,r]of Object.entries(RULES))if(r.test(publisherText)&&!publisherHits.includes(k))publisherHits.push(k);
    if(/\b(national|india|indian|domestic)\b/i.test(publisherText)&&!publisherHits.includes('National'))publisherHits.push('National');
  }
  // Categories that publishers rarely have dedicated sections for.
  // These will always use keyword classification even when publisher categories exist.
  const publisherRareCategories=['Muslims','Artificial Intelligence','Cricket','Bollywood','Startups','Automobile'];

  // If publisher categories were found, use them as the primary source.
  // Only supplement with keyword rules for categories publishers rarely categorize.
  const hits=[...publisherHits];
  const hay=(a.title||'')+' '+(a.summary||'');

  if(hits.length){
    // Publisher categories exist - only apply keyword rules for rare categories
    for(const[k,r]of Object.entries(RULES)){
      if(hits.includes(k))continue;
      if(publisherRareCategories.includes(k)&&r.test(hay))hits.push(k);
    }
  }else{
    // No publisher categories found - use full keyword classification
    for(const[k,r]of Object.entries(RULES))if(r.test(hay)&&!hits.includes(k))hits.push(k);
    if(!hits.length&&NATIONAL.test(a.title||''))hits.push('National');
  }

  // Separate supplementary tags from primary categories
  const supplementaryTags=[];
  const primaryCategories=[];

  // Define which categories are supplementary (can overlap)
  const supplementaryCategories=['Muslims'];

  // Sports and Entertainment can be supplementary when Cricket/Bollywood are present
  if(hits.includes('Cricket')&&!hits.includes('Sports'))supplementaryTags.push('Sports');
  if(hits.includes('Bollywood')&&!hits.includes('Entertainment'))supplementaryTags.push('Entertainment');

  // Keep the Muslims topic as an additional tag even when a publisher section
  // such as Politics or Opinion has already been assigned.
  if(RULES.Muslims.test(hay)&&!hits.includes('Muslims'))supplementaryTags.push('Muslims');

  // Separate hits into primary and supplementary
  for(const hit of hits){
    if(supplementaryCategories.includes(hit)){
      if(!supplementaryTags.includes(hit))supplementaryTags.push(hit);
    }else if(!supplementaryTags.includes(hit)){
      primaryCategories.push(hit);
    }
  }

  // If no primary category found, use 'General'
  const primary=primaryCategories[0]||'General';
  const tags=[...primaryCategories.slice(1),...supplementaryTags];

  return { primary, tags };
}
