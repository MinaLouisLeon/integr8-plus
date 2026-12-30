import { configure } from '@testing-library/react';

/**
 * `findBy…` and `waitFor` give up after one second by default. The release run
 * tests every package on a small runner, where a screen's first answer can take
 * longer, and that failed the 2.4.1 release. The shared screen packages wait
 * five seconds too.
 */
configure({ asyncUtilTimeout: 5000 });
