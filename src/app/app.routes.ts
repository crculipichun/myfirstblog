import { Routes } from '@angular/router';
import { App } from '@capacitor/app';

/** La APK «NavInside Calibrador» (id terminado en .calibrador) abre directo en los recorridos. */
const esCalibrador = async (): Promise<boolean> => {
  try {
    return (await App.getInfo()).id.endsWith('.calibrador');
  } catch {
    return false;
  }
};

export const routes: Routes = [
  {
    path: 'home',
    loadComponent: () => import('./home/home.page').then((m) => m.HomePage),
  },
  {
    path: 'recorridos',
    loadComponent: () => import('./recorridos/recorridos.page').then((m) => m.RecorridosPage),
  },
  {
    path: '',
    pathMatch: 'full',
    canMatch: [esCalibrador],
    redirectTo: 'recorridos',
  },
  {
    path: '',
    redirectTo: 'home',
    pathMatch: 'full',
  },
];
